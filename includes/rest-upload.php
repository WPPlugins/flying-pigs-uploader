<?php
/**
 * Chunked-batch upload endpoint.
 *
 * Wire model (desktop-app semantics): every file part — original,
 * each sub-size — is a CHUNK STREAM identified by a client fileId. Small
 * files are single-chunk streams; a large original spans several batches.
 * The client packs chunks from any mix of files into each multipart POST up
 * to the byte budget, so every round trip is full. A media ITEM entry rides
 * in the batch that carries the last chunk of its parts and references the
 * completed streams by fileId; the server then assembles the attachment.
 *
 * Chunks are written at their offset into uploads/fpig-staging/{user}/{session}/{fileId} and
 * RENAMED into the Media Library when their item is processed — the staging
 * file IS the final bytes, so "copy to the library" is a same-filesystem
 * rename, and a failed item leaves its staged streams in place for a retry
 * without re-uploading.
 *
 * The chunks themselves are PACKED: the client concatenates every chunk in
 * the batch into one big buffer form field (b0, b1, … — a new field only when
 * a buffer would exceed the per-file upload limit), and each chunk entry
 * names its buffer plus its byte range inside it. A batch of hundreds of
 * small files therefore uses a couple of file fields, far under PHP's
 * max_file_uploads, and the descriptors travel in the batch JSON.
 *
 * POST /fpig/v1/upload  (multipart/form-data)
 *   batch   JSON {
 *     session: "<uuid>",
 *     cleanup: bool,             // delete the session dir after this batch
 *     retry: int,                // >0 when the client re-sends a batch whose
 *                                // earlier POST failed (network/timeout/5xx)
 *     entries: [
 *       { kind:"chunk", slot:"c1", fileId:"…", offset:0, total:123456,
 *         buffer:"b0", start:0, size:65536 },
 *       { kind:"item",  slot:"i1", fileName:"…", width, height,
 *         overwrite, attachmentId, postMode, postMtime, fileMtime, title, altText,
 *         original: { fileId },
 *         scaled?:  { fileId, width, height },
 *         sizes?:   { <name>: { fileId, width, height } } }
 *     ]
 *   }
 *   b0, b1, …   packed buffer file fields the chunk entries point into
 *
 * Entries are processed in order and independently; the response carries one
 * result (or error) per entry, so one bad file never fails the batch.
 *
 * Retries: a failed batch POST is re-cut by the client into fresh batches
 * (new slots) and sent again; chunk writes are positional (any order,
 * re-sends overwrite the same range). An item that reaches the server twice
 * is processed once: when the first attempt completed but its response was
 * lost (proxy timeout, dropped connection, a 5xx after the work was done),
 * the recorded result — one small JSON per finished item in the session
 * dir, keyed by the item's original stream id, which survives a re-cut —
 * is replayed, and chunks feeding a finished item are acknowledged without
 * being written. Without this a lost response meant the item's streams
 * were already renamed into the library, so the retry answered "never
 * staged" for every item whose chunks had gone in an earlier batch, and
 * inserted a duplicate for every item whose chunks rode in the same one.
 *
 * GET /fpig/v1/lookup?filename=  overwrite target lookup (exact basename match
 *   against _wp_attached_file; multiple candidates = safety stop).
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

const FPIG_STAGING_MAX_AGE = DAY_IN_SECONDS;

function fpig_upload_permission( WP_REST_Request $request ) {
	if ( ! is_user_logged_in() || ! current_user_can( 'upload_files' ) ) {
		return new WP_Error(
			'rest_cannot_upload',
			__( 'Sorry, you are not allowed to upload media.', 'flying-pigs-uploader' ),
			array( 'status' => rest_authorization_required_code() )
		);
	}
	return true;
}

/* ---------------------------------------------------------------------- *
 * Staging.
 * ---------------------------------------------------------------------- */

function fpig_id_ok( string $id ): bool {
	return (bool) preg_match( '/^[A-Za-z0-9-]{1,64}$/', $id );
}

/**
 * Per-user, per-session staging directory under uploads.
 *
 * @return string|WP_Error Absolute path.
 */
function fpig_session_dir( string $session ) {
	if ( ! fpig_id_ok( $session ) ) {
		return new WP_Error( 'fpig_bad_session', __( 'Invalid session id.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
	}

	$dir = trailingslashit( wp_get_upload_dir()['basedir'] ) . 'fpig-staging/' . get_current_user_id() . '/' . $session;
	if ( ! wp_mkdir_p( $dir ) ) {
		return new WP_Error( 'fpig_staging_dir', __( 'Could not create the staging directory.', 'flying-pigs-uploader' ), array( 'status' => 500 ) );
	}
	return $dir;
}

/**
 * A write that failed for lack of room — the OS quota (errno 122, what a
 * hosting plan's storage limit looks like from inside) or a full volume
 * (ENOSPC) — is a server condition every further batch will hit too.
 * disk_free_space() cannot see a quota (the volume reports gigabytes
 * free), so the write itself is the only witness: turn its OS message
 * into the 507 that stops the run with the reason.
 *
 * @param string $what What was being written, for the message.
 * @return WP_Error|null Null when the last error was not about space.
 */
function fpig_disk_error( string $what ) {
	$last = error_get_last();
	$msg  = is_array( $last ) ? (string) ( $last['message'] ?? '' ) : '';
	if ( ! preg_match( '/quota exceeded|no space left|errno=(?:122|28)\b/i', $msg ) ) {
		return null;
	}
	$reason = false !== stripos( $msg, 'quota' )
		? __( 'the hosting account\'s storage quota is used up', 'flying-pigs-uploader' )
		: __( 'the disk is full', 'flying-pigs-uploader' );
	fpig_log( 1, 'batch refused', array( 'reason' => 'disk', 'what' => $what, 'os' => $msg ) );
	/* translators: 1: what was being written, 2: why (quota used up / disk full), 3: the OS error text */
	return new WP_Error( 'fpig_server_disk', sprintf( /* translators: 1: what could not be written, 2: reason, 3: system error detail */ __( 'The server could not write %1$s: %2$s (%3$s). Free up space on the server, then start again.', 'flying-pigs-uploader' ), $what, $reason, trim( preg_replace( '/^\w+\(\):\s*/', '', $msg ) ) ), array( 'status' => 507 ) );
}

function fpig_staged_path( string $session_dir, string $file_id ) {
	if ( ! fpig_id_ok( $file_id ) ) {
		return new WP_Error( 'fpig_bad_file_id', __( 'Invalid file id.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
	}
	return trailingslashit( $session_dir ) . $file_id;
}

/**
 * Write one chunk into its staging file at the chunk's offset, reading its
 * byte range out of the packed buffer field it names. Writes are positional,
 * so chunks may arrive in any order and a re-sent chunk (batch retry) simply
 * overwrites the same range — nothing on disk is ever truncated or trusted.
 * Completeness is the client's contract: an item is only sent once every
 * chunk batch of its streams has succeeded.
 *
 * @return array|WP_Error {received, complete}
 */
function fpig_store_chunk( array $entry, array $files, string $session_dir ) {
	$file_id = (string) ( $entry['fileId'] ?? '' );
	$offset  = absint( $entry['offset'] ?? 0 );
	$total   = absint( $entry['total'] ?? 0 );
	$buffer  = sanitize_key( (string) ( $entry['buffer'] ?? '' ) );
	$start   = absint( $entry['start'] ?? 0 );
	$size    = absint( $entry['size'] ?? 0 );

	$staged = fpig_staged_path( $session_dir, $file_id );
	if ( is_wp_error( $staged ) ) {
		return $staged;
	}

	if ( $total <= 0 || $size <= 0 || '' === $buffer ) {
		return new WP_Error( 'fpig_bad_chunk', __( 'Chunk entry is missing total, size, or buffer.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
	}

	if ( $offset + $size > $total ) {
		return new WP_Error( 'fpig_chunk_overflow', __( 'Chunk range exceeds the declared total.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
	}

	if ( empty( $files[ $buffer ]['tmp_name'] ) || ! is_uploaded_file( $files[ $buffer ]['tmp_name'] ) ) {
		return new WP_Error( 'fpig_missing_buffer', sprintf( /* translators: %s: form field */ __( 'Missing packed buffer field "%s".', 'flying-pigs-uploader' ), $buffer ), array( 'status' => 400 ) );
	}
	$tmp         = $files[ $buffer ]['tmp_name'];
	$buffer_size = (int) filesize( $tmp );

	if ( $start + $size > $buffer_size ) {
		return new WP_Error( 'fpig_bad_segment', sprintf( /* translators: 1: start, 2: size, 3: buffer size */ __( 'Chunk segment %1$d+%2$d exceeds buffer size %3$d.', 'flying-pigs-uploader' ), $start, $size, $buffer_size ), array( 'status' => 400 ) );
	}

	// phpcs:ignore WordPress.WP.AlternativeFunctions.file_system_operations_fopen -- Positional write; WP_Filesystem has no seek API. 'c' creates without truncating.
	$out = fopen( $staged, 'c+b' );
	// phpcs:ignore WordPress.WP.AlternativeFunctions.file_system_operations_fopen -- Seeked read of the packed buffer tmp file.
	$in  = $out ? fopen( $tmp, 'rb' ) : false;
	if ( ! $out || ! $in ) {
		return fpig_disk_error( __( 'a staging file', 'flying-pigs-uploader' ) ) ?: new WP_Error( 'fpig_stage_failed', __( 'Could not open the staging file.', 'flying-pigs-uploader' ), array( 'status' => 500 ) );
	}
	fseek( $in, $start );
	fseek( $out, $offset );
	$written = stream_copy_to_stream( $in, $out, $size );
	// phpcs:ignore WordPress.WP.AlternativeFunctions.file_system_operations_fclose -- Paired with fopen above.
	fclose( $in );
	// phpcs:ignore WordPress.WP.AlternativeFunctions.file_system_operations_fclose -- Paired with fopen above.
	fclose( $out );

	if ( $written !== $size ) {
		return fpig_disk_error( __( 'a staging file', 'flying-pigs-uploader' ) ) ?: new WP_Error( 'fpig_stage_failed', __( 'Short write to the staging file.', 'flying-pigs-uploader' ), array( 'status' => 500 ) );
	}

	clearstatcache( true, $staged );
	$received = (int) filesize( $staged );

	return array(
		'received' => $received,
		'complete' => $received >= $total,
	);
}

/* ---------------------------------------------------------------------- *
 * Retry state: one small JSON per processed item, keyed by batch slot.
 * ---------------------------------------------------------------------- */

/**
 * Resolve a completed staged stream for an item role.
 *
 * @return array|WP_Error {path, type, ext}
 */
function fpig_resolve_stream( $ref, string $session_dir, string $reference_name, bool $require_image = true ) {
	if ( ! is_array( $ref ) || empty( $ref['fileId'] ) ) {
		return new WP_Error( 'fpig_missing_stream', __( 'Item references a missing file stream.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
	}

	$staged = fpig_staged_path( $session_dir, (string) $ref['fileId'] );
	if ( is_wp_error( $staged ) ) {
		return $staged;
	}
	if ( ! file_exists( $staged ) ) {
		return new WP_Error( 'fpig_stream_incomplete', sprintf( /* translators: %s: file id */ __( 'File stream "%s" was never staged.', 'flying-pigs-uploader' ), $ref['fileId'] ), array( 'status' => 400 ) );
	}

	$filetype = wp_check_filetype_and_ext( $staged, $reference_name );
	if ( empty( $filetype['ext'] ) || empty( $filetype['type'] ) ) {
		return new WP_Error( 'fpig_bad_type', __( 'A staged file is not an allowed type.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
	}
	if ( $require_image && 0 !== strpos( $filetype['type'], 'image/' ) ) {
		return new WP_Error( 'fpig_bad_type', __( 'A staged file is not an allowed image type.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
	}
	if ( ! $require_image && ! in_array( $filetype['type'], get_allowed_mime_types(), true ) ) {
		return new WP_Error( 'fpig_bad_type', __( 'This file type is not allowed on this site.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
	}

	return array(
		'path' => $staged,
		'type' => $filetype['type'],
		'ext'  => $filetype['ext'],
	);
}

/**
 * Move a staged stream into its final Media Library location (rename on the
 * same filesystem — staging lives under uploads for exactly this reason).
 */
function fpig_place_stream( string $staged, string $dest ): bool {
	// phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged, WordPress.WP.AlternativeFunctions.rename_rename -- Same-filesystem move inside uploads (staging → library), which WP_Filesystem cannot do atomically; failure handled by the boolean check.
	if ( ! @rename( $staged, $dest ) ) {
		return false;
	}
	$stat  = stat( dirname( $dest ) );
	$perms = $stat ? ( $stat['mode'] & 0000666 ) : 0644;
	// phpcs:ignore WordPress.WP.AlternativeFunctions.file_system_operations_chmod -- Match wp_handle_upload() permission normalization.
	@chmod( $dest, $perms );
	return true;
}

/**
 * Best-effort cleanup: this session's dir when asked, and any of the user's
 * stale session dirs past the staging max age.
 */
function fpig_cleanup_staging( string $session_dir, bool $delete_session ): void {
	$user_root = dirname( $session_dir );

	if ( $delete_session && is_dir( $session_dir ) ) {
		foreach ( (array) glob( trailingslashit( $session_dir ) . '*' ) as $file ) {
			if ( is_file( $file ) ) {
				wp_delete_file( $file );
			}
		}
		// phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged, WordPress.WP.AlternativeFunctions.file_system_operations_rmdir -- Removing the plugin's own empty staging directory under uploads; failure is harmless.
		@rmdir( $session_dir );
	}

	foreach ( (array) glob( trailingslashit( $user_root ) . '*', GLOB_ONLYDIR ) as $dir ) {
		if ( $dir !== $session_dir && filemtime( $dir ) < time() - FPIG_STAGING_MAX_AGE ) {
			foreach ( (array) glob( trailingslashit( $dir ) . '*' ) as $file ) {
				if ( is_file( $file ) ) {
					wp_delete_file( $file );
				}
			}
			// phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged, WordPress.WP.AlternativeFunctions.file_system_operations_rmdir -- Removing the plugin's own empty staging directory under uploads; failure is harmless.
			@rmdir( $dir );
		}
	}
}

/**
 * POST /fpig/v1/sessions  { sessions: [id, …] }
 *
 * Session cleanup, the desktop app's removeSessions: the client remembers
 * every session it has uploaded under and sends the list before a run and
 * after one finishes; the server deletes those sessions' staging dirs (the
 * current user's only) and answers with the ids it removed, which the
 * client then forgets. A crashed tab or a stopped run therefore leaves no
 * staged chunks behind past the next run from the same browser. Stale dirs
 * older than FPIG_STAGING_MAX_AGE are swept at the same time.
 */
function fpig_sessions_cleanup( WP_REST_Request $request ) {
	$ids     = (array) $request->get_param( 'sessions' );
	$removed = array();
	$root    = trailingslashit( wp_get_upload_dir()['basedir'] ) . 'fpig-staging/' . get_current_user_id();
	foreach ( $ids as $id ) {
		$id = (string) $id;
		if ( '' === $id || ! preg_match( '/^[A-Za-z0-9-]{8,64}$/', $id ) ) {
			continue;
		}
		$dir = $root . '/' . $id;
		if ( is_dir( $dir ) ) {
			foreach ( (array) glob( trailingslashit( $dir ) . '*' ) as $file ) {
				if ( is_file( $file ) ) {
					wp_delete_file( $file );
				}
			}
			// phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged, WordPress.WP.AlternativeFunctions.file_system_operations_rmdir -- Removing the plugin's own empty staging directory under uploads; failure is harmless.
			@rmdir( $dir );
		}
		// Gone (or never existed): the client can forget it either way.
		$removed[] = $id;
	}
	if ( is_dir( $root ) ) {
		fpig_cleanup_staging( $root . '/-', false ); // stale sweep only
	}
	fpig_log( 2, 'sessions cleanup', array( 'asked' => count( $ids ), 'removed' => count( $removed ) ) );
	return rest_ensure_response( array( 'removed' => $removed ) );
}

/* ---------------------------------------------------------------------- *
 * Item manifests.
 * ---------------------------------------------------------------------- */

/**
 * Sanitize one item entry.
 *
 * @return array|WP_Error
 */
/**
 * Detect every active media-folder plugin and return their folder lists.
 *
 * FileBird, Real Media Library, and CatFolders keep folders in their own
 * tables behind plugin APIs; everything else that matters (Media Library
 * Assistant, HappyFiles, Premio Folders, Wicked Folders' taxonomy mode, …)
 * registers a hierarchical taxonomy on attachments.
 *
 * @return array[] Each: { provider, taxonomy?, label, folders: [{id,name,parent}] }
 */
function fpig_get_media_folders(): array {
	static $cached = null;
	if ( null !== $cached ) {
		return $cached;
	}
	$sources = array();

	// Real Media Library: custom-table folders behind the wp_rml_* API.
	if ( function_exists( 'wp_rml_objects' ) && function_exists( 'wp_rml_move' ) ) {
		$folders = array();
		foreach ( (array) wp_rml_objects() as $folder ) {
			$parent = (int) $folder->getParent();
			$folders[] = array(
				'id'     => (int) $folder->getId(),
				'name'   => (string) $folder->getName(),
				'parent' => $parent > 0 ? $parent : 0,
			);
		}
		$sources[] = array(
			'provider' => 'rml',
			'label'    => __( 'RML folder', 'flying-pigs-uploader' ),
			'folders'  => $folders,
		);
	}

	if ( class_exists( '\\FileBird\\Model\\Folder' ) && method_exists( '\\FileBird\\Model\\Folder', 'allFolders' ) ) {
		$folders = array();
		foreach ( (array) \FileBird\Model\Folder::allFolders( 'id, name, parent' ) as $folder ) {
			$folders[] = array(
				'id'     => (int) $folder->id,
				'name'   => (string) $folder->name,
				'parent' => (int) $folder->parent,
			);
		}
		$sources[] = array(
			'provider' => 'filebird',
			'label'    => __( 'FileBird folder', 'flying-pigs-uploader' ),
			'folders'  => $folders,
		);
	}

	// CatFolders (WP Media Folders): custom tables via FolderModel.
	if ( class_exists( '\\CatFolders\\Models\\FolderModel' ) ) {
		$folders = array();
		$flat    = \CatFolders\Models\FolderModel::get_all( null, true );
		foreach ( (array) ( $flat['tree'] ?? array() ) as $folder ) {
			$folders[] = array(
				'id'     => (int) $folder->id,
				'name'   => (string) $folder->title,
				'parent' => max( 0, (int) $folder->parent ),
			);
		}
		$sources[] = array(
			'provider' => 'catfolders',
			'label'    => __( 'CatFolders folder', 'flying-pigs-uploader' ),
			'folders'  => $folders,
		);
	}

	// Mediamatic (Media Library Folders): custom tables via its Folder_Manager.
	if ( class_exists( '\\Mediamatic\\Plugin' ) && ! empty( \Mediamatic\Plugin::get_instance()->folder_manager ) ) {
		$folders = array();
		foreach ( (array) \Mediamatic\Plugin::get_instance()->folder_manager->get_folders() as $folder ) {
			// get_folders() returns ARRAY_A rows.
			$folders[] = array(
				'id'     => (int) ( $folder['id'] ?? 0 ),
				'name'   => (string) ( $folder['name'] ?? '' ),
				'parent' => (int) ( $folder['parent_id'] ?? 0 ),
			);
		}
		$sources[] = array(
			'provider' => 'mediamatic',
			'label'    => __( 'Mediamatic folder', 'flying-pigs-uploader' ),
			'folders'  => $folders,
		);
	}

	// Filorium: a hierarchical `filorium_folder` taxonomy with its UI off (so the
	// general rule below would skip it). A folder's slug is its UUID; folders in
	// Filorium's trash carry `_filorium_trashed` and are left out.
	if ( class_exists( 'Filorium_Folders' ) && taxonomy_exists( 'filorium_folder' ) ) {
		$terms   = get_terms(
			array(
				'taxonomy'   => 'filorium_folder',
				'hide_empty' => false,
			)
		);
		$folders = array();
		foreach ( is_wp_error( $terms ) ? array() : $terms as $term ) {
			if ( get_term_meta( (int) $term->term_id, '_filorium_trashed', true ) ) {
				continue;
			}
			$folders[] = array(
				'id'     => (int) $term->term_id,
				'name'   => (string) $term->name,
				'parent' => (int) $term->parent,
			);
		}
		$sources[] = array(
			'provider' => 'filorium',
			'label'    => __( 'Filorium folder', 'flying-pigs-uploader' ),
			'folders'  => $folders,
		);
	}

	// Known folder taxonomies first, by name — Organize Media Folder's is
	// flat and hidden, so it would fail the general rule below — then any
	// hierarchical taxonomy with a UI.
	$preferred  = array( 'media_folder', 'happyfiles_category', 'attachment_category', 'folder', 'omf_folders' );
	$all        = get_object_taxonomies( 'attachment', 'objects' );
	$taxonomies = array_filter(
		$all,
		static function ( $tax ) {
			return $tax->hierarchical && $tax->show_ui;
		}
	);
	$chosen = null;
	foreach ( $preferred as $name ) {
		if ( isset( $all[ $name ] ) ) {
			$chosen = $all[ $name ];
			break;
		}
	}
	if ( ! $chosen && $taxonomies ) {
		$chosen = reset( $taxonomies );
	}
	if ( $chosen ) {
		$terms = get_terms(
			array(
				'taxonomy'   => $chosen->name,
				'hide_empty' => false,
			)
		);
		$folders = array();
		foreach ( is_wp_error( $terms ) ? array() : $terms as $term ) {
			$folders[] = array(
				'id'     => (int) $term->term_id,
				'name'   => (string) $term->name,
				'parent' => (int) $term->parent,
			);
		}
		$sources[] = array(
			'provider' => 'taxonomy',
			'taxonomy' => $chosen->name,
			'label'    => $chosen->labels->singular_name,
			'folders'  => $folders,
		);
	}

	$cached = $sources;
	return $cached;
}

/** Assign an uploaded attachment into media folders, one id per provider. */
function fpig_assign_folder( int $attachment_id, array $selection ): void {
	if ( $attachment_id <= 0 || ! $selection ) {
		return;
	}
	foreach ( fpig_get_media_folders() as $source ) {
		$folder_id = absint( $selection[ $source['provider'] ] ?? 0 );
		if ( $folder_id <= 0 || ! in_array( $folder_id, wp_list_pluck( $source['folders'], 'id' ), true ) ) {
			continue;
		}
		switch ( $source['provider'] ) {
			case 'rml':
				wp_rml_move( $folder_id, array( $attachment_id ), true );
				break;
			case 'filebird':
				\FileBird\Model\Folder::setFoldersForPosts( array( $attachment_id ), $folder_id );
				break;
			case 'catfolders':
				\CatFolders\Models\FolderModel::set_attachments( $folder_id, array( $attachment_id ), false );
				break;
			case 'mediamatic':
				\Mediamatic\Plugin::get_instance()->folder_manager->set_attachments_folders( array( $attachment_id ), array( $folder_id ) );
				break;
			case 'filorium':
				// Filorium's public API (added after 1.0.1, on the author's word):
				// takes the folder's term ID, appends, and writes the "filed by / at"
				// stamp. A new upload has no folder yet, so appending files it. Older
				// Filorium: its own move, which does the same for one file.
				if ( function_exists( 'filorium_assign_folder' ) ) {
					filorium_assign_folder( $attachment_id, $folder_id );
					break;
				}
				$term = get_term( $folder_id, 'filorium_folder' );
				if ( $term instanceof WP_Term && class_exists( 'Filorium_Assets' ) && method_exists( 'Filorium_Assets', 'move' ) ) {
					Filorium_Assets::move( array( $attachment_id ), $term->slug );
				} elseif ( $term instanceof WP_Term ) {
					wp_set_object_terms( $attachment_id, array( $folder_id ), 'filorium_folder', false );
				}
				break;
			case 'taxonomy':
				wp_set_object_terms( $attachment_id, array( $folder_id ), $source['taxonomy'], false );
				break;
		}
	}
}

function fpig_sanitize_item( array $data ) {
	// Current = leave the post date alone; Now = stamp upload time (matters
	// on overwrite); File = the file's mtime; Custom = postMtime.
	$post_mode = isset( $data['postMode'] ) && in_array( $data['postMode'], array( 'Current', 'Now', 'File', 'Custom' ), true )
		? $data['postMode']
		: 'Current';
	$file_date_mode = isset( $data['fileDateMode'] ) && in_array( $data['fileDateMode'], array( 'current', 'file', 'custom' ), true )
		? $data['fileDateMode']
		: 'current';

	$manifest = array(
		'slot'         => sanitize_key( (string) ( $data['slot'] ?? '' ) ),
		'fileName'     => sanitize_file_name( wp_basename( (string) ( $data['fileName'] ?? '' ) ) ),
		'width'        => absint( $data['width'] ?? 0 ),
		'height'       => absint( $data['height'] ?? 0 ),
		// Browser processing off: the original comes alone and WordPress makes
		// the sizes here, the way its own uploader does.
		'serverSizes'  => ! empty( $data['serverSizes'] ),
		'folders'      => is_array( $data['folders'] ?? null )
			? array_map( 'absint', array_filter( $data['folders'], 'is_scalar' ) )
			: array(),
		'postMode'     => $post_mode,
		'postMtime'    => absint( $data['postMtime'] ?? 0 ),
		'fileDateMode' => $file_date_mode,
		'pathMtime'    => absint( $data['pathMtime'] ?? 0 ),
		'fileMtime'    => absint( $data['fileMtime'] ?? 0 ),
		'title'        => sanitize_text_field( (string) ( $data['title'] ?? '' ) ),
		'altText'      => sanitize_text_field( (string) ( $data['altText'] ?? '' ) ),
		'original'     => is_array( $data['original'] ?? null ) ? $data['original'] : null,
		'scaled'       => null,
		'sizes'        => array(),
	);

	if ( '' === $manifest['fileName'] || '' === $manifest['slot'] || null === $manifest['original'] ) {
		return new WP_Error( 'fpig_bad_item', __( 'Item entry is missing fileName, slot, or original stream.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
	}

	$registered = wp_get_registered_image_subsizes();

	if ( isset( $data['sizes'] ) && is_array( $data['sizes'] ) ) {
		foreach ( $data['sizes'] as $name => $dims ) {
			// Size names keep their case: sanitize_key() would lowercase
			// "RoboGalleryPreload" and the lookup below would drop the size.
			$name = (string) $name;
			if ( ! preg_match( '/^[A-Za-z0-9_.-]{1,100}$/', $name ) || ! isset( $registered[ $name ] ) || ! is_array( $dims ) ) {
				continue;
			}
			$manifest['sizes'][ $name ] = array(
				'fileId' => (string) ( $dims['fileId'] ?? '' ),
				'width'  => absint( $dims['width'] ?? 0 ),
				'height' => absint( $dims['height'] ?? 0 ),
			);
		}
	}

	if ( isset( $data['scaled'] ) && is_array( $data['scaled'] ) ) {
		$manifest['scaled'] = array(
			'fileId' => (string) ( $data['scaled']['fileId'] ?? '' ),
			'width'  => absint( $data['scaled']['width'] ?? 0 ),
			'height' => absint( $data['scaled']['height'] ?? 0 ),
		);
	}

	/*
	 * Next-gen format companions: each rides as its own staged stream and is
	 * placed NEXT TO the file it accompanies as <target>.webp / <target>.avif
	 * (the appended-suffix convention WebP Express / Cache Enabler style
	 * servers pick up). 'of' names the target role.
	 */
	$manifest['companions'] = array();
	if ( isset( $data['companions'] ) && is_array( $data['companions'] ) ) {
		$max = 2 * ( 2 + count( $manifest['sizes'] ) );
		foreach ( array_slice( $data['companions'], 0, $max ) as $companion ) {
			if ( ! is_array( $companion ) ) {
				continue;
			}
			$format = (string) ( $companion['format'] ?? '' );
			$of     = (string) ( $companion['of'] ?? '' );
			if ( ! in_array( $format, array( 'webp', 'avif' ), true ) ) {
				continue;
			}
			$valid_of = in_array( $of, array( 'original', 'scaled' ), true )
				|| ( 0 === strpos( $of, 'size:' ) && isset( $manifest['sizes'][ substr( $of, 5 ) ] ) );
			if ( ! $valid_of ) {
				continue;
			}
			$manifest['companions'][] = array(
				'fileId' => (string) ( $companion['fileId'] ?? '' ),
				'format' => $format,
				'of'     => $of,
			);
		}
	}

	return $manifest;
}

/**
 * Place next-gen companions next to their placed targets and record them in
 * postmeta for later cleanup. Companion failures never fail the item — the
 * media itself is already complete.
 *
 * @param array $placed Map of role ('original'|'scaled'|'size:<name>') => absolute path.
 * @return string[] Uploads-relative companion paths that were placed.
 */
function fpig_place_companions( array $manifest, array $placed, string $session_dir, int $attachment_id ): array {
	$stored = array();

	foreach ( $manifest['companions'] as $companion ) {
		$target = $placed[ $companion['of'] ] ?? '';
		if ( '' === $target ) {
			continue;
		}

		$stream = fpig_resolve_stream( array( 'fileId' => $companion['fileId'] ), $session_dir, 'companion.' . $companion['format'] );
		if ( is_wp_error( $stream ) || 'image/' . $companion['format'] !== $stream['type'] ) {
			continue;
		}

		$dest = $target . '.' . $companion['format'];
		if ( fpig_place_stream( $stream['path'], $dest ) ) {
			$stored[] = _wp_relative_upload_path( $dest );
		}
	}

	// Merge with what is already recorded: on a server-side run (Browser
	// processing off, or an engine that cannot start on the device) the
	// server-made companions are recorded before this runs and there are no
	// browser ones — overwriting, or clearing, the record here left those
	// .webp/.avif files orphaned when the attachment was deleted.
	$already = get_post_meta( $attachment_id, '_csu_companions', true );
	$all     = array_values( array_unique( array_merge( is_array( $already ) ? $already : array(), $stored ) ) );
	if ( ! empty( $all ) ) {
		update_post_meta( $attachment_id, '_csu_companions', $all );
	} else {
		delete_post_meta( $attachment_id, '_csu_companions' );
	}

	return $stored;
}


/**
 * Server-side companions: WebP/AVIF for the main file and every size, made
 * with WordPress's own image editor once the server has made the sizes
 * (Browser processing off, and the free plugin, where the browser makes
 * nothing). Honors the Formats panel: a quality per format and
 * discard-when-larger. AVIF only where the host's image library writes it;
 * the log says so once per item when it cannot.
 *
 * @return string[] Upload-relative paths written (also recorded in postmeta for cleanup).
 */
function fpig_server_companions( int $attachment_id, array $meta, string $main_file ): array {
	$formats = fpig_get_formats_settings();
	$wanted  = array();
	if ( ! empty( $formats['addWebp'] ) ) {
		$wanted['webp'] = array( 'mime' => 'image/webp', 'quality' => max( 1, min( 100, (int) $formats['webpQuality'] ) ), 'discard' => ! empty( $formats['discardWebpLarger'] ) );
	}
	if ( ! empty( $formats['addAvif'] ) ) {
		$wanted['avif'] = array( 'mime' => 'image/avif', 'quality' => max( 1, min( 100, (int) $formats['avifQuality'] ) ), 'discard' => ! empty( $formats['discardAvifLarger'] ) );
	}
	foreach ( $wanted as $ext => $spec ) {
		if ( ! wp_image_editor_supports( array( 'mime_type' => $spec['mime'] ) ) ) {
			unset( $wanted[ $ext ] );
			fpig_log( 1, 'server companions: this host cannot write ' . $spec['mime'], array( 'attachment' => $attachment_id ) );
		}
	}
	if ( ! $wanted ) {
		return array();
	}
	$dir     = dirname( $main_file );
	$targets = array( '' => $main_file ); // size name => file; '' is the original
	foreach ( ( $meta['sizes'] ?? array() ) as $size_name => $size ) {
		if ( is_array( $size ) && ! empty( $size['file'] ) ) {
			$targets[ (string) $size_name ] = $dir . '/' . $size['file'];
		}
	}
	$stored = get_post_meta( $attachment_id, '_csu_companions', true );
	$stored = is_array( $stored ) ? $stored : array();
	$made   = array();
	foreach ( $targets as $size_name => $path ) {
		if ( ! is_file( $path ) ) {
			continue;
		}
		foreach ( $wanted as $ext => $spec ) {
			if ( '' !== $size_name && in_array( $size_name, (array) ( $formats[ $ext . 'SkipSizes' ] ?? array() ), true ) ) {
				continue; // this size gets no companion of this format (Sizes panel)
			}
			$editor = wp_get_image_editor( $path );
			if ( is_wp_error( $editor ) ) {
				continue 2;
			}
			$editor->set_quality( $spec['quality'] );
			$saved = $editor->save( $path . '.' . $ext, $spec['mime'] );
			if ( is_wp_error( $saved ) || empty( $saved['path'] ) || ! is_file( $saved['path'] ) ) {
				continue;
			}
			if ( $spec['discard'] && (int) wp_filesize( $saved['path'] ) >= (int) wp_filesize( $path ) ) {
				wp_delete_file( $saved['path'] ); // bigger than its source: not worth serving
				continue;
			}
			$made[] = _wp_relative_upload_path( $saved['path'] );
		}
	}
	if ( $made ) {
		update_post_meta( $attachment_id, '_csu_companions', array_values( array_unique( array_merge( $stored, $made ) ) ) );
	}
	return $made;
}

/**
 * Delete the companion files recorded for an attachment.
 */
function fpig_delete_companion_files( int $attachment_id ): void {
	$basedir = trailingslashit( wp_get_upload_dir()['basedir'] );
	$paths   = array();
	$stored  = get_post_meta( $attachment_id, '_csu_companions', true );
	foreach ( is_array( $stored ) ? $stored : array() as $relative ) {
		$paths[] = $basedir . ltrim( wp_normalize_path( (string) $relative ), '/' );
	}
	// Belt and braces: whatever the record says, a .webp/.avif sidecar beside
	// the main file or any size is ours (nothing else writes photo.jpg.webp),
	// so sweep those too — covers uploads whose record was lost.
	$main = (string) get_attached_file( $attachment_id );
	if ( '' !== $main ) {
		$meta = wp_get_attachment_metadata( $attachment_id );
		$files = array( $main );
		foreach ( ( is_array( $meta ) ? ( $meta['sizes'] ?? array() ) : array() ) as $size ) {
			if ( is_array( $size ) && ! empty( $size['file'] ) ) {
				$files[] = dirname( $main ) . '/' . $size['file'];
			}
		}
		foreach ( $files as $file ) {
			foreach ( array( '.webp', '.avif' ) as $sidecar ) {
				$paths[] = $file . $sidecar;
			}
		}
	}
	$inside = wp_normalize_path( $basedir );
	foreach ( array_unique( $paths ) as $path ) {
		// Only .webp/.avif sidecars under uploads (the Pro-only path helper is not in the Free build).
		if ( is_file( $path ) && preg_match( '/\.(webp|avif)$/', $path ) && 0 === strpos( wp_normalize_path( $path ), $inside ) ) {
			wp_delete_file( $path );
		}
	}
	delete_post_meta( $attachment_id, '_csu_companions' );
}
add_action( 'delete_attachment', 'fpig_delete_companion_files' );

/**
 * @return array{post_date:string,post_date_gmt:string}|null Null for Current.
 */
function fpig_resolve_post_dates( array $manifest ) {
	$mtime = 0;
	if ( 'Now' === $manifest['postMode'] ) {
		$mtime = time();
	} elseif ( 'File' === $manifest['postMode'] ) {
		$mtime = $manifest['fileMtime'];
	} elseif ( 'Custom' === $manifest['postMode'] ) {
		$mtime = $manifest['postMtime'];
	}

	if ( $mtime <= 0 ) {
		return null;
	}

	$gmt = gmdate( 'Y-m-d H:i:s', $mtime );
	return array(
		'post_date'     => get_date_from_gmt( $gmt ),
		'post_date_gmt' => $gmt,
	);
}

/* ---------------------------------------------------------------------- *
 * Retry replay state: one small JSON per finished item, keyed by the
 * item's original stream id.
 * ---------------------------------------------------------------------- */

function fpig_item_state_path( string $session_dir, string $file_id ): string {
	return trailingslashit( $session_dir ) . 'done-' . $file_id . '.json';
}

/** Every stream id an item entry references (original, scaled, sizes, companions). */
function fpig_entry_file_ids( array $entry ): array {
	$ids  = array();
	$walk = static function ( $node ) use ( &$walk, &$ids ) {
		if ( ! is_array( $node ) ) {
			return;
		}
		if ( isset( $node['fileId'] ) && is_string( $node['fileId'] ) && fpig_id_ok( $node['fileId'] ) ) {
			$ids[ $node['fileId'] ] = true;
		}
		foreach ( $node as $child ) {
			$walk( $child );
		}
	};
	$walk( $entry );
	return array_keys( $ids );
}

/** @return array{result:array,fileIds:array}|null */
function fpig_item_state_read( string $session_dir, string $file_id ) {
	$path = fpig_item_state_path( $session_dir, $file_id );
	if ( ! is_file( $path ) ) {
		return null;
	}
	// phpcs:ignore WordPress.WP.AlternativeFunctions.file_get_contents_file_get_contents -- Plugin-owned JSON under uploads.
	$state = json_decode( (string) file_get_contents( $path ), true );
	if ( ! is_array( $state ) || empty( $state['result'] ) || ! is_array( $state['result'] ) ) {
		return null;
	}
	$state['fileIds'] = isset( $state['fileIds'] ) && is_array( $state['fileIds'] ) ? $state['fileIds'] : array();
	return $state;
}

function fpig_item_state_write( string $session_dir, string $file_id, array $result, array $file_ids ): void {
	$payload = wp_json_encode( array( 'result' => $result, 'fileIds' => array_values( $file_ids ) ) );
	if ( false !== $payload ) {
		// phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged, WordPress.WP.AlternativeFunctions.file_system_operations_file_put_contents -- Plugin-owned marker under uploads; a failed write only costs the replay.
		@file_put_contents( fpig_item_state_path( $session_dir, $file_id ), $payload, LOCK_EX );
	}
}

/**
 * Process an item once per session. A retry of a batch whose first attempt
 * is still running on the server waits on the item's lock, then finds the
 * recorded result and replays it instead of racing the first attempt for
 * the same staged streams.
 *
 * @return array|WP_Error Result with 'replayed' => true when recorded earlier.
 */
function fpig_process_item_once( array $entry, string $session_dir ) {
	$file_id = (string) ( $entry['original']['fileId'] ?? '' );
	if ( '' === $file_id || ! fpig_id_ok( $file_id ) ) {
		return fpig_process_item( $entry, $session_dir );
	}

	// phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged, WordPress.WP.AlternativeFunctions.file_system_operations_fopen -- Advisory lock file in the plugin's own staging dir; WP_Filesystem has no flock.
	$lock = @fopen( trailingslashit( $session_dir ) . 'lock-' . $file_id, 'c' );
	if ( $lock ) {
		flock( $lock, LOCK_EX );
	}

	$state = fpig_item_state_read( $session_dir, $file_id );
	if ( $state ) {
		$result             = $state['result'];
		$result['replayed'] = true;
	} else {
		$result = fpig_process_item( $entry, $session_dir );
		if ( ! is_wp_error( $result ) ) {
			fpig_item_state_write( $session_dir, $file_id, $result, fpig_entry_file_ids( $entry ) );
		}
	}

	if ( $lock ) {
		flock( $lock, LOCK_UN );
		// phpcs:ignore WordPress.WP.AlternativeFunctions.file_system_operations_fclose -- Paired with the fopen above; WP_Filesystem has no flock.
		fclose( $lock );
	}
	return $result;
}

/**
 * Room for this batch on the uploads volume. A host that is out of disk
 * (a 100k-image library on a small sandbox) leaves staged streams truncated
 * — "not an allowed type", "could not place the original" — one file at a
 * time; better to refuse the batch with a 507 and stop the run with the
 * reason. One statvfs per batch.
 *
 * @param int      $needed Bytes the batch's chunks will write.
 * @param int|null $free   Free bytes (tests); null reads the volume.
 * @return WP_Error|null
 */
function fpig_check_disk_space( string $session_dir, int $needed, $free = null ) {
	$margin = 64 * MB_IN_BYTES; // room for the library files the same items will become, and WordPress itself
	// Two volumes matter: PHP's upload temp dir takes the packed buffers
	// first (upload error 7 when it is full, often a small separate
	// volume), then the uploads tree takes the staged streams and the
	// library files.
	$tmp    = (string) ini_get( 'upload_tmp_dir' );
	$places = array(
		'uploads'  => $session_dir,
		'temp dir' => '' !== $tmp ? $tmp : sys_get_temp_dir(),
	);
	foreach ( $places as $label => $dir ) {
		if ( null !== $free && 'uploads' !== $label ) {
			continue; // a given figure (tests) stands for the uploads volume only
		}
		// phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged -- Unknown free space (restricted host) means no verdict.
		$have = null !== $free ? $free : @disk_free_space( $dir );
		if ( false === $have || null === $have || (float) $have >= $needed + $margin ) {
			continue;
		}
		fpig_log( 1, 'batch refused', array( 'reason' => 'disk', 'where' => $label, 'dir' => $dir, 'free' => (int) $have, 'needed' => $needed ) );
		/* translators: 1: which volume (uploads, temp dir), 2: its path, 3: free space, 4: batch size */
		return new WP_Error( 'fpig_server_disk', sprintf( /* translators: 1: volume label, 2: directory, 3: free space, 4: space this batch needs */ __( 'The server is out of disk space on its %1$s volume (%2$s): %3$s free, this batch needs %4$s plus room for the library files. Free up space on the server, then start again.', 'flying-pigs-uploader' ), $label, $dir, size_format( (int) $have ), size_format( $needed ) ), array( 'status' => 507 ) );
	}
	return null;
}

/**
 * Every packed buffer field the chunk entries name must have reached PHP.
 * When one is missing the whole batch is refused with a status the client
 * acts on, instead of 200 lines of "Missing packed buffer field" and an
 * item failure per file: 413 (PHP's upload_max_filesize or post_max_size,
 * a proxy or a security module dropping the field) makes the client re-cut
 * into smaller batches; 507 (no temp dir, no disk space) stops the run
 * with the reason.
 *
 * @return WP_Error|null
 */
function fpig_check_packed_buffers( array $entries, array $files ) {
	$named = array();
	foreach ( $entries as $entry ) {
		if ( is_array( $entry ) && 'chunk' === (string) ( $entry['kind'] ?? '' ) ) {
			$buffer = sanitize_key( (string) ( $entry['buffer'] ?? '' ) );
			if ( '' !== $buffer ) {
				$named[ $buffer ] = true;
			}
		}
	}
	foreach ( array_keys( $named ) as $buffer ) {
		$file = isset( $files[ $buffer ] ) && is_array( $files[ $buffer ] ) ? $files[ $buffer ] : null;
		$err  = $file ? (int) ( $file['error'] ?? UPLOAD_ERR_NO_FILE ) : UPLOAD_ERR_NO_FILE;
		if ( UPLOAD_ERR_OK === $err && ! empty( $file['tmp_name'] ) && is_uploaded_file( $file['tmp_name'] ) ) {
			continue;
		}
		$request = isset( $_SERVER['CONTENT_LENGTH'] ) ? size_format( (int) $_SERVER['CONTENT_LENGTH'] ) : '?';
		$limits  = sprintf( 'upload_max_filesize=%s post_max_size=%s request=%s', ini_get( 'upload_max_filesize' ), ini_get( 'post_max_size' ), $request );
		fpig_log( 1, 'batch refused', array( 'buffer' => $buffer, 'upload_error' => $err, 'limits' => $limits ) );
		switch ( $err ) {
			case UPLOAD_ERR_INI_SIZE:
			case UPLOAD_ERR_FORM_SIZE:
				/* translators: 1: request size, 2: PHP upload_max_filesize */
				return new WP_Error( 'fpig_buffer_too_large', sprintf( /* translators: 1: packed upload size, 2: upload_max_filesize */ __( 'PHP refused this batch: its packed upload (%1$s) is over upload_max_filesize (%2$s) at this URL. Retrying in smaller batches.', 'flying-pigs-uploader' ), $request, ini_get( 'upload_max_filesize' ) ), array( 'status' => 413 ) );
			case UPLOAD_ERR_PARTIAL:
				return new WP_Error( 'fpig_buffer_partial', __( 'The packed upload arrived incomplete.', 'flying-pigs-uploader' ), array( 'status' => 503 ) );
			case UPLOAD_ERR_NO_TMP_DIR:
			case UPLOAD_ERR_CANT_WRITE:
				/* translators: %d: PHP upload error code */
				return new WP_Error( 'fpig_server_disk', sprintf( /* translators: %d: PHP upload error code */ __( 'PHP could not save the upload on the server (upload error %d: no temp directory or no free disk space). Free up space on the server, then start again.', 'flying-pigs-uploader' ), $err ), array( 'status' => 507 ) );
			default:
				/* translators: 1: form field name, 2: PHP upload error code, 3: server limits */
				return new WP_Error( 'fpig_missing_buffer', sprintf( /* translators: 1: form field name, 2: PHP upload error code, 3: relevant PHP limits */ __( 'The packed upload field "%1$s" did not reach PHP (upload error %2$d; %3$s): a proxy or security module may have dropped it, or the request is over post_max_size. Retrying in smaller batches.', 'flying-pigs-uploader' ), $buffer, $err, $limits ), array( 'status' => 413 ) );
		}
	}
	return null;
}

/* ---------------------------------------------------------------------- *
 * Batch dispatch.
 * ---------------------------------------------------------------------- */

/**
 * Keep the login alive while a run is going. WordPress never refreshes a
 * login cookie by itself, so a run that outlives the login (2 days, 14 with
 * Remember Me, often less on managed hosts) stalls on an expired session.
 * Once the login is inside its last hours, extend the session and re-issue
 * the cookie for the SAME session token — every batch is a chance to do it.
 */
function fpig_keep_login_alive(): void {
	$cookie = wp_parse_auth_cookie( '', 'logged_in' );
	$uid    = get_current_user_id();
	if ( ! $uid || ! $cookie || empty( $cookie['expiration'] ) || empty( $cookie['token'] ) ) {
		return;
	}
	$remaining = (int) $cookie['expiration'] - time();
	/**
	 * Filters how close to expiry (in seconds) a login is refreshed during a run.
	 *
	 * @since 0.11.2
	 *
	 * @param int $threshold Seconds left on the login cookie below which it is renewed. Default 12 hours.
	 */
	$threshold = (int) apply_filters( 'fpig_login_keepalive_threshold', 12 * HOUR_IN_SECONDS );
	if ( $remaining > $threshold ) {
		return;
	}
	$manager = WP_Session_Tokens::get_instance( $uid );
	$session = $manager->get( $cookie['token'] );
	if ( ! $session ) {
		return;
	}
	// wp_set_auth_cookie() with a token reuses it but leaves the stored
	// session's expiry alone, so extend that first or the new cookie would
	// outlive the session it names.
	/**
	 * This filter is documented in wp-includes/pluggable.php
	 *
	 * @since 0.11.2
	 */
	$session['expiration'] = time() + (int) apply_filters( 'auth_cookie_expiration', 2 * DAY_IN_SECONDS, $uid, false ); // phpcs:ignore WordPress.NamingConventions.PrefixAllGlobals.NonPrefixedHooknameFound -- Core filter, read with core's own default.
	$manager->update( $cookie['token'], $session );
	wp_set_auth_cookie( $uid, false, '', $cookie['token'] );
	fpig_log( 2, 'login kept alive', array( 'had_left_s' => $remaining ) );
}

function fpig_upload_batch( WP_REST_Request $request ) {
	fpig_keep_login_alive();
	$raw = $request->get_param( 'batch' );
	if ( ! is_string( $raw ) || '' === $raw ) {
		// PHP drops the whole form, files and fields alike, when the request
		// is over post_max_size; say so with a 413 so the client re-cuts.
		$length = isset( $_SERVER['CONTENT_LENGTH'] ) ? (int) $_SERVER['CONTENT_LENGTH'] : 0;
		$limit  = wp_convert_hr_to_bytes( (string) ini_get( 'post_max_size' ) );
		if ( $length > 0 && $limit > 0 && $length > $limit ) {
			fpig_log( 1, 'batch refused', array( 'reason' => 'post_max_size', 'request' => $length, 'post_max_size' => $limit ) );
			/* translators: 1: request size, 2: PHP post_max_size */
			return new WP_Error( 'fpig_post_too_large', sprintf( /* translators: 1: request size, 2: post_max_size */ __( 'PHP dropped this batch: the request (%1$s) is over post_max_size (%2$s). Retrying in smaller batches.', 'flying-pigs-uploader' ), size_format( $length ), ini_get( 'post_max_size' ) ), array( 'status' => 413 ) );
		}
		return new WP_Error( 'fpig_no_batch', __( 'Missing batch manifest.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
	}

	$data = json_decode( $raw, true );
	if ( ! is_array( $data ) || empty( $data['entries'] ) || ! is_array( $data['entries'] ) || empty( $data['session'] ) ) {
		return new WP_Error( 'fpig_bad_batch', __( 'Batch manifest is not valid.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
	}

	if ( count( $data['entries'] ) > 600 ) {
		return new WP_Error( 'fpig_batch_too_large', __( 'Too many entries in one batch.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
	}

	$session_dir = fpig_session_dir( (string) $data['session'] );
	if ( is_wp_error( $session_dir ) ) {
		return $session_dir;
	}

	// phpcs:ignore Squiz.PHP.DiscouragedFunctions.Discouraged -- Large batches may exceed the default execution budget.
	set_time_limit( 0 );

	$files    = $request->get_file_params();
	$refused  = fpig_check_packed_buffers( $data['entries'], $files );
	if ( ! $refused ) {
		$needed = 0;
		foreach ( $data['entries'] as $entry ) {
			if ( is_array( $entry ) && 'chunk' === (string) ( $entry['kind'] ?? '' ) ) {
				$needed += absint( $entry['size'] ?? 0 );
			}
		}
		$refused = fpig_check_disk_space( $session_dir, $needed );
	}
	if ( $refused ) {
		return $refused;
	}
	$results  = array();
	$started  = microtime( true );
	$items    = 0;
	$delivered = 0; // new media entries this batch, for the corn ask
	$errors   = 0;
	$replayed = 0;

	// Streams of items this session already finished: their chunks in a
	// re-sent batch are acknowledged, not written (the files were renamed
	// into the library by the attempt whose response was lost).
	$done_streams = array();
	foreach ( $data['entries'] as $entry ) {
		if ( ! is_array( $entry ) || 'item' !== (string) ( $entry['kind'] ?? '' ) ) {
			continue;
		}
		$file_id = (string) ( $entry['original']['fileId'] ?? '' );
		$state   = '' !== $file_id && fpig_id_ok( $file_id ) ? fpig_item_state_read( $session_dir, $file_id ) : null;
		if ( $state ) {
			foreach ( $state['fileIds'] as $id ) {
				$done_streams[ (string) $id ] = true;
			}
		}
	}

	foreach ( $data['entries'] as $entry ) {
		$entry = is_array( $entry ) ? $entry : array();
		$slot  = sanitize_key( (string) ( $entry['slot'] ?? '' ) );
		$kind  = (string) ( $entry['kind'] ?? '' );

		if ( 'chunk' === $kind ) {
			$file_id = (string) ( $entry['fileId'] ?? '' );
			if ( isset( $done_streams[ $file_id ] ) ) {
				$result = array( 'received' => absint( $entry['total'] ?? 0 ), 'complete' => true, 'replayed' => true );
			} else {
				$result = fpig_store_chunk( $entry, $files, $session_dir );
			}
		} elseif ( 'item' === $kind ) {
			$items++;
			$item_started = microtime( true );
			$result       = fpig_process_item_once( $entry, $session_dir );
			$item_ms = (int) ( ( microtime( true ) - $item_started ) * 1000 );
		} else {
			$result = new WP_Error( 'fpig_bad_entry', __( 'Unknown batch entry kind.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
		}

		if ( is_wp_error( $result ) && 'fpig_server_disk' === $result->get_error_code() ) {
			return $result; // no room for anything else in this batch either
		}
		if ( is_wp_error( $result ) ) {
			$errors++;
			fpig_log( 1, 'entry failed', array(
				'kind' => $kind,
				'slot' => $slot,
				'code' => $result->get_error_code(),
				'msg'  => $result->get_error_message(),
			) );
			$results[] = array(
				'slot'    => $slot,
				'error'   => true,
				'code'    => $result->get_error_code(),
				'message' => $result->get_error_message(),
			);
		} else {
			if ( 'item' === $kind && ! empty( $result['replayed'] ) ) {
				$replayed++; // counted toward usage by the attempt that did the work
				fpig_log( 2, 'item replayed', array( 'slot' => $slot, 'attachment' => $result['attachmentId'] ?? 0 ) );
			} elseif ( 'item' === $kind ) {
				$delivered++;
				fpig_log( 3, 'item done', array(
					'slot'       => $slot,
					'attachment' => $result['attachmentId'] ?? 0,
					'sizes'      => count( $result['sizes'] ?? array() ),
					'companions' => $result['companions'] ?? 0,
					'ms'         => $item_ms,
					'timing'     => $result['timing'] ?? null,
				) );
			}
			$result['slot'] = $slot;
			$results[]      = $result;
		}
	}

	fpig_corn_record( $delivered );

	fpig_cleanup_staging( $session_dir, ! empty( $data['cleanup'] ) );

	fpig_log( 2, 'batch done', array(
		'session'  => substr( (string) $data['session'], 0, 8 ),
		'entries'  => count( $data['entries'] ),
		'items'    => $items,
		'replayed' => $replayed,
		'errors'   => $errors,
		'ms'       => (int) ( ( microtime( true ) - $started ) * 1000 ),
	) );

	// Two server figures. serverMs is this handler's own time, from entering
	// the upload to leaving it: what the plugin costs the host per batch, and
	// what the client's "server" column and its lane rule read. wpMs is what
	// came before it: WordPress and the site's plugins booting for this
	// request, from core's $timestart (set in wp-settings.php once PHP has
	// the whole body) to the handler. On a shared host that boot runs to
	// seconds and used to be counted as server time, so a run with 0.2 s of
	// plugin work per batch read as "the server took 30%" and lost its lanes.
	// NOT REQUEST_TIME_FLOAT for the start: Apache stamps that when the
	// request HEADERS arrive, so on a host where the body trickles in
	// (Bluehost's HTTP/2 window: 25 MB in 28 s) it swallowed the upload.
	$request_started = isset( $GLOBALS['timestart'] ) ? (float) $GLOBALS['timestart'] : $started;
	return rest_ensure_response( array(
		'results'  => $results,
		'serverMs' => (int) round( ( microtime( true ) - $started ) * 1000 ),
		'wpMs'     => (int) round( max( 0, $started - $request_started ) * 1000 ),
	) );
}

/**
 * Assemble one media item from its completed staged streams.
 *
 * @return array|WP_Error
 */
function fpig_process_item( array $entry, string $session_dir ) {
	$manifest = fpig_sanitize_item( $entry );
	if ( is_wp_error( $manifest ) ) {
		return $manifest;
	}

	// The original may be any type this site allows; sizes and companions
	// remain image-only (their resolvers keep the stricter default).
	$original = fpig_resolve_stream( $manifest['original'], $session_dir, $manifest['fileName'], false );
	if ( is_wp_error( $original ) ) {
		return $original;
	}

	return fpig_create_flow( $manifest, $original, $session_dir );
}

/**
 * wp_unique_filename() without the directory scan.
 *
 * Core lists the whole destination directory (scandir + a regex per entry)
 * on every call to keep a new "photo.jpg" from clobbering an existing
 * "photo-300x200.jpg". With year/month folders holding an original plus
 * every generated size, that list grows by a dozen or more entries per
 * upload, so a long run climbs: ~50 ms per file at 20k entries, and the
 * CPU graph stair-steps. The desktop plugin hit the same shape with a
 * per-item sweep of the upload directory and removed it.
 *
 * This plugin knows exactly which sibling names it is about to place
 * (-scaled and each -WxH from the manifest), so it checks only those with
 * file_exists(): a handful of stats per file, whatever the folder holds.
 * Same numbering rules as core: a stem that already ends in -WxH, -scaled
 * or -rotated always gets a number; the extension comes back lower-cased.
 */
function fpig_unique_filename( string $dir, string $filename, array $manifest ): string {
	$suffixes = array();
	if ( null !== $manifest['scaled'] ) {
		$suffixes[] = '-scaled';
	}
	foreach ( $manifest['sizes'] as $dims ) {
		$suffixes[] = sprintf( '-%dx%d', $dims['width'], $dims['height'] );
	}
	$suffixes = array_values( array_unique( $suffixes ) );

	$callback = static function ( $dir, $name, $ext ) use ( $suffixes ) {
		$dir    = trailingslashit( $dir );
		$ext    = (string) $ext;
		$lc_ext = strtolower( $ext );
		$fname  = '' !== $ext ? substr( $name, 0, -strlen( $ext ) ) : $name;
		$number = 0;
		if ( '' !== $fname && preg_match( '/-(?:\d+x\d+|scaled|rotated)$/', $fname ) ) {
			$number = 1;
		}
		$taken = static function ( string $stem ) use ( $dir, $ext, $lc_ext, $suffixes ): bool {
			if ( file_exists( $dir . $stem . $lc_ext ) || ( $ext !== $lc_ext && file_exists( $dir . $stem . $ext ) ) ) {
				return true;
			}
			foreach ( $suffixes as $suffix ) {
				if ( file_exists( $dir . $stem . $suffix . $lc_ext ) ) {
					return true;
				}
			}
			return false;
		};
		$stem = $number ? "{$fname}-{$number}" : $fname;
		$i    = 0;
		while ( $i < 10000 && $taken( $stem ) ) {
			++$number;
			++$i;
			$stem = "{$fname}-{$number}";
		}
		return $stem . $lc_ext;
	};

	return wp_unique_filename( $dir, $filename, $callback );
}

/**
 * Drop generated-size metadata entries that can't render, so WordPress's
 * runtime srcset never points at a missing or oversized file. Ported from the
 * desktop Me Up app: after an overwrite or resize a stale size entry — one with
 * no file, one larger than the current original (even if an old file lingers on
 * disk), or one whose file is gone — makes the browser fetch a deleted -WxH URL
 * even when the main src is valid. Keeping the metadata honest prevents that.
 */
function fpig_prune_missing_metadata_sizes( int $attachment_id, array $meta ): array {
	if ( empty( $meta['sizes'] ) || ! is_array( $meta['sizes'] ) ) {
		return $meta;
	}
	$basedir = trailingslashit( wp_normalize_path( (string) wp_get_upload_dir()['basedir'] ) );
	$rel     = isset( $meta['file'] ) ? (string) $meta['file'] : '';
	if ( '' !== $rel ) {
		$size_dir = trailingslashit( $basedir . ltrim( dirname( $rel ), './' ) );
	} else {
		$attached = get_attached_file( $attachment_id );
		$size_dir = $attached ? trailingslashit( wp_normalize_path( dirname( (string) $attached ) ) ) : '';
	}
	if ( '' === $size_dir ) {
		return $meta;
	}
	$main_w = isset( $meta['width'] ) ? (int) $meta['width'] : 0;
	$main_h = isset( $meta['height'] ) ? (int) $meta['height'] : 0;
	foreach ( $meta['sizes'] as $name => $size ) {
		if ( empty( $size['file'] ) ) {
			unset( $meta['sizes'][ $name ] );
			continue;
		}
		$w = isset( $size['width'] ) ? (int) $size['width'] : 0;
		$h = isset( $size['height'] ) ? (int) $size['height'] : 0;
		if ( ( $main_w > 0 && $w > $main_w ) || ( $main_h > 0 && $h > $main_h ) ) {
			unset( $meta['sizes'][ $name ] ); // larger than the current original
			continue;
		}
		if ( ! file_exists( wp_normalize_path( $size_dir . wp_basename( (string) $size['file'] ) ) ) ) {
			unset( $meta['sizes'][ $name ] ); // file gone from disk
		}
	}
	return $meta;
}

/**
 * Fresh upload: rename all staged streams into place, insert the attachment,
 * write full metadata.
 *
 * @return array|WP_Error
 */
function fpig_create_flow( array $manifest, array $original, string $session_dir ) {
	$dates = fpig_resolve_post_dates( $manifest );

	// The FILE DATE choice alone picks the destination year/month dir
	// (Current = now); the post date is a separate choice.
	// In the site's timezone, as core files an attachment by its local
	// post date: a file saved late on June 30 UTC belongs to July here.
	$time = null;
	if ( 'file' === $manifest['fileDateMode'] && $manifest['fileMtime'] > 0 ) {
		$time = wp_date( 'Y-m', $manifest['fileMtime'] );
	} elseif ( 'custom' === $manifest['fileDateMode'] && $manifest['pathMtime'] > 0 ) {
		$time = wp_date( 'Y-m', $manifest['pathMtime'] );
	}

	$uploads = wp_upload_dir( $time ? $time . '-01' : null );
	if ( false !== $uploads['error'] ) {
		return new WP_Error( 'fpig_upload_dir', $uploads['error'], array( 'status' => 500 ) );
	}

	$dir  = $uploads['path'];
	$base = fpig_unique_filename( $dir, $manifest['fileName'], $manifest );
	$stem = pathinfo( $base, PATHINFO_FILENAME );
	$ext  = pathinfo( $base, PATHINFO_EXTENSION );

	$moved   = array();
	$cleanup = static function () use ( &$moved ) {
		foreach ( $moved as $path ) {
			wp_delete_file( $path );
		}
	};

	$original_dest = trailingslashit( $dir ) . $base;
	if ( ! fpig_place_stream( $original['path'], $original_dest ) ) {
		return fpig_disk_error( __( 'a media library file', 'flying-pigs-uploader' ) ) ?: new WP_Error( 'fpig_move_failed', __( 'Could not place the original into the media library.', 'flying-pigs-uploader' ), array( 'status' => 500 ) );
	}
	$moved[]  = $original_dest;
	$placed   = array( 'original' => $original_dest );

	$main_file = $original_dest;
	$meta      = array(
		'width'  => $manifest['width'],
		'height' => $manifest['height'],
		'sizes'  => array(),
	);

	if ( null !== $manifest['scaled'] ) {
		$scaled_stream = fpig_resolve_stream( $manifest['scaled'], $session_dir, $manifest['fileName'] );
		if ( is_wp_error( $scaled_stream ) ) {
			$cleanup();
			return $scaled_stream;
		}
		$scaled_dest = trailingslashit( $dir ) . $stem . '-scaled.' . $ext;
		if ( ! fpig_place_stream( $scaled_stream['path'], $scaled_dest ) ) {
			$cleanup();
			return new WP_Error( 'fpig_move_failed', __( 'Could not place the scaled image.', 'flying-pigs-uploader' ), array( 'status' => 500 ) );
		}
		$moved[]                = $scaled_dest;
		$placed['scaled']       = $scaled_dest;
		$main_file              = $scaled_dest;
		$meta['width']          = $manifest['scaled']['width'];
		$meta['height']         = $manifest['scaled']['height'];
		$meta['original_image'] = $base;
	}

	foreach ( $manifest['sizes'] as $name => $dims ) {
		$stream = fpig_resolve_stream( $dims, $session_dir, $manifest['fileName'] );
		if ( is_wp_error( $stream ) ) {
			$cleanup();
			return $stream;
		}
		// The size's own extension: the main file's (case kept, so an overwrite
		// keeps the size's name) unless the size is another format — a WebP-only
		// upload can carry a size ticked for AVIF alone (photo-150x150.avif).
		$size_ext  = ( $stream['type'] !== $original['type'] && ! empty( $stream['ext'] ) ) ? $stream['ext'] : $ext;
		$size_name = sprintf( '%s-%dx%d.%s', $stem, $dims['width'], $dims['height'], $size_ext );
		$size_dest = trailingslashit( $dir ) . $size_name;
		if ( ! fpig_place_stream( $stream['path'], $size_dest ) ) {
			$cleanup();
			return new WP_Error( 'fpig_move_failed', __( 'Could not place a sub-size image.', 'flying-pigs-uploader' ), array( 'status' => 500 ) );
		}
		$moved[]                   = $size_dest;
		$placed[ 'size:' . $name ] = $size_dest;

		$meta['sizes'][ $name ] = array(
			'file'      => $size_name,
			'width'     => $dims['width'],
			'height'    => $dims['height'],
			'mime-type' => $stream['type'],
			'filesize'  => (int) wp_filesize( $size_dest ),
		);
	}

	$meta['file']     = _wp_relative_upload_path( $main_file );
	$meta['filesize'] = (int) wp_filesize( $main_file );

	$attachment = array(
		'post_mime_type' => $original['type'],
		'post_title'     => '' !== $manifest['title'] ? $manifest['title'] : $stem,
		'post_content'   => '',
		'post_status'    => 'inherit',
		'guid'           => trailingslashit( $uploads['url'] ) . wp_basename( $main_file ),
	);
	if ( $dates ) {
		$attachment['post_date']     = $dates['post_date'];
		$attachment['post_date_gmt'] = $dates['post_date_gmt'];
	}

	$attachment_id = fpig_without_optimizers( static function () use ( $attachment, $main_file ) {
		return wp_insert_attachment( $attachment, $main_file, 0, true );
	} );
	if ( is_wp_error( $attachment_id ) ) {
		$cleanup();
		return $attachment_id;
	}

	$is_image = 0 === strpos( (string) $original['type'], 'image/' );

	if ( $is_image && ! $manifest['serverSizes'] ) {
		$meta = fpig_prune_missing_metadata_sizes( $attachment_id, $meta );
		// The files landed final: no optimizer plugin gets a turn on them.
		fpig_without_optimizers( static function () use ( $attachment_id, $meta ) {
			wp_update_attachment_metadata( $attachment_id, $meta );
		} );
	} else {
		/*
		 * Non-image types (video, audio, PDF, …) never had client-side work,
		 * so run core's metadata reader: ID3/duration for audio-video, PDF
		 * preview where Imagick supports it. Cheap relative to image resizing.
		 */
		unset( $meta['width'], $meta['height'] );
		// wp_generate_attachment_metadata() lives in wp-admin/includes/image.php.
		// For audio and video it calls wp_read_audio_metadata() and
		// wp_read_video_metadata(), which live in wp-admin/includes/media.php
		// and are only loaded on admin screens; a REST request must load them.
		require_once ABSPATH . 'wp-admin/includes/image.php';
		if ( 0 === strpos( (string) $original['type'], 'audio/' ) || 0 === strpos( (string) $original['type'], 'video/' ) ) {
			require_once ABSPATH . 'wp-admin/includes/media.php';
		}
		// No "-scaled" copy here either (see the threshold note in the main file).
		add_filter( 'big_image_size_threshold', '__return_false', 100 );
		// The Sizes panel and the JPG quality apply to server-made sizes too.
		$disabled     = fpig_get_disabled_sizes();
		$sizes_filter = static function ( $sizes ) use ( $disabled ) {
			return array_diff_key( (array) $sizes, array_flip( $disabled ) );
		};
		$jpg_quality    = max( 1, min( 100, (int) fpig_get_media_settings()['jpgQuality'] ) );
		$quality_filter = static function ( $quality, $mime ) use ( $jpg_quality ) {
			return 'image/jpeg' === $mime ? $jpg_quality : $quality;
		};
		add_filter( 'intermediate_image_sizes_advanced', $sizes_filter, 100 );
		add_filter( 'wp_editor_set_quality', $quality_filter, 100, 2 );
		// Server-made sizes are the pig's too: no optimizer plugin gets a turn.
		$generated = fpig_without_optimizers( static function () use ( $attachment_id, $main_file ) {
			return wp_generate_attachment_metadata( $attachment_id, $main_file );
		} );
		remove_filter( 'wp_editor_set_quality', $quality_filter, 100 );
		remove_filter( 'intermediate_image_sizes_advanced', $sizes_filter, 100 );
		remove_filter( 'big_image_size_threshold', '__return_false', 100 );
		$meta = is_array( $generated ) && $generated ? array_merge( $meta, $generated ) : $meta;
		$meta = fpig_prune_missing_metadata_sizes( $attachment_id, $meta );
		fpig_without_optimizers( static function () use ( $attachment_id, $meta ) {
			wp_update_attachment_metadata( $attachment_id, $meta );
		} );
		if ( $is_image && $manifest['serverSizes'] ) {
			$server_companions = fpig_server_companions( $attachment_id, $meta, $main_file );
		}
	}

	if ( '' !== $manifest['altText'] ) {
		update_post_meta( $attachment_id, '_wp_attachment_image_alt', $manifest['altText'] );
	}

	if ( $manifest['fileMtime'] > 0 ) {
		// phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged, WordPress.WP.AlternativeFunctions.file_system_operations_touch -- Keeps the source file's modification time on the uploaded copy (WP_Filesystem has no utime); failure is harmless.
		@touch( $main_file, $manifest['fileMtime'] );
	}

	/**
	 * Fires after a complete batch-item upload.
	 *
	 * @param int   $attachment_id Attachment ID.
	 * @param array $meta          Full attachment metadata written.
	 * @param array $manifest      Sanitized item manifest.
	 */
	$companions = array_merge( fpig_place_companions( $manifest, $placed, $session_dir, $attachment_id ), $server_companions ?? array() );

	fpig_assign_folder( $attachment_id, $manifest['folders'] );

	/**
	 * Fires once an uploaded entry is in the media library with its sizes filed.
	 *
	 * @since 0.11.2
	 *
	 * @param int   $attachment_id The new or replaced attachment.
	 * @param array $meta          Its attachment metadata, as saved.
	 * @param array $manifest      The upload manifest the browser sent for it.
	 */
	do_action( 'fpig_after_upload', $attachment_id, $meta, $manifest );

	return array(
		'attachmentId' => $attachment_id,
		'overWritten'  => false,
		'url'          => wp_get_attachment_url( $attachment_id ),
		'file'         => $meta['file'],
		'sizes'        => array_keys( $meta['sizes'] ),
		'companions'   => count( $companions ),
	);
}




add_action(
	'rest_api_init',
	static function () {
		register_rest_route(
			'fpig/v1',
			'/upload',
			array(
				'methods'             => WP_REST_Server::CREATABLE,
				'callback'            => 'fpig_upload_batch',
				'permission_callback' => 'fpig_upload_permission',
			)
		);

		register_rest_route(
			'fpig/v1',
			'/sessions',
			array(
				'methods'             => WP_REST_Server::CREATABLE,
				'callback'            => 'fpig_sessions_cleanup',
				'permission_callback' => 'fpig_upload_permission',
			)
		);

	}
);
