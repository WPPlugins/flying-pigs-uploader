<?php
/**
 * Watermark settings: one option, exposed to the uploader page at load and
 * editable through a small REST endpoint.
 *
 * The watermark image itself is stored inline in the option as a data URL
 * (capped at 1MB decoded) — watermark PNGs are small, and this keeps the
 * Media Library free of utility images and the page free of extra fetches.
 * The browser worker composites it client-side before sub-sizes are cut, so
 * every generated size inherits the mark from the watermarked base image.
 *
 * Advanced settings: client-side throttling knobs applied by the batcher —
 * request timeout, periodic pause, server IO rate cap, files/second cap, and
 * batch budget overrides (which can only LOWER the server-derived limits).
 *
 * GET  /fpig/v1/settings   read both groups (upload_files)
 * POST /fpig/v1/settings   save { watermark?: {...}, advanced?: {...} }
 *                         (manage_options — the config affects every user's
 *                         uploads, so it is admin-gated)
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}


const FPIG_ADVANCED_OPTION = 'fpig_advanced';

function fpig_advanced_defaults(): array {
	return array(
		'uploadTimeoutSec'  => 370, // Network monitor window: failed requests for this long without a success stop the run (desktop: 2×180s+10).
		'pauseEnabled'      => false,
		'pauseEverySec'     => 60,  // Pause the batcher every N seconds…
		'pauseForSec'       => 6,   // …for this long.
		'maxRateMBps'       => 0,   // Server IO cap, MB/s (one decimal). 0 = unlimited.
		'maxFilesPerSec'    => 0,   // Media items per second. 0 = unlimited.
		'batchBytesMB'      => 25,  // MB per batch POST; capped at 25.
		'maxBatchEntries'   => 0,   // Entry-count override. 0 = default.
		'imageWorkers'      => 0,   // Image worker cap; 0 = auto (from the core count). Each worker holds up to 1GB of wasm heap.
		'autoPopOut'        => true, // Open the pop-out progress window when a run starts (Chrome, Edge, Brave, Firefox).
		'clientSide'        => true, // Off = upload originals and let WordPress make the sizes (timing the WordPress way).
		'clientLogLevel'    => 1,   // 0 Off · 1 Errors · 2 Info · 3 Verbose. Errors by default: lane drops, 503s and worker crashes are what explain a slow run, and a site should always have them.
		'serverLogLevel'    => 1,
	);
}

function fpig_get_advanced_settings(): array {
	$stored   = get_option( FPIG_ADVANCED_OPTION );
	$settings = wp_parse_args( is_array( $stored ) ? $stored : array(), fpig_advanced_defaults() );
	if ( ! defined( 'FPIG_PRO_BUILD' ) ) {
		foreach ( array( 'uploadLanes', 'linkHostMBps', 'linkLineMBps', 'linkChecked', 'linkProtocol', 'linkEdge', 'linkAuto' ) as $pro_key ) { // pro-key: Pro settings this plugin does not have (a site that ran Pro may still store them)
			unset( $settings[ $pro_key ] );
		}
	}
	// Pre-0.8.7 options stored 0 as "auto"; the field now always holds 1–25.
	if ( (int) $settings['batchBytesMB'] < 2 ) {
		$settings['batchBytesMB'] = 25;
	}
	return $settings;
}

/**
 * Clamp advanced settings into sane ranges.
 */
function fpig_sanitize_advanced( array $body, array $current ): array {
	$next = $current;

	if ( array_key_exists( 'uploadTimeoutSec', $body ) ) {
		$next['uploadTimeoutSec'] = max( 30, min( 3600, absint( $body['uploadTimeoutSec'] ) ) );
	}
	if ( array_key_exists( 'pauseEnabled', $body ) ) {
		$next['pauseEnabled'] = ! empty( $body['pauseEnabled'] );
	}
	if ( array_key_exists( 'pauseEverySec', $body ) ) {
		$next['pauseEverySec'] = max( 5, min( 3600, absint( $body['pauseEverySec'] ) ) );
	}
	if ( array_key_exists( 'pauseForSec', $body ) ) {
		$next['pauseForSec'] = max( 1, min( 600, absint( $body['pauseForSec'] ) ) );
	}
	if ( array_key_exists( 'maxRateMBps', $body ) ) {
		$next['maxRateMBps'] = max( 0, min( 1000, round( (float) $body['maxRateMBps'], 1 ) ) );
	}
	if ( array_key_exists( 'maxFilesPerSec', $body ) ) {
		$next['maxFilesPerSec'] = max( 0, min( 1000, absint( $body['maxFilesPerSec'] ) ) );
	}
	if ( array_key_exists( 'batchBytesMB', $body ) ) {
		$next['batchBytesMB'] = max( 2, min( 25, absint( $body['batchBytesMB'] ) ) );
	}
	if ( array_key_exists( 'maxBatchEntries', $body ) ) {
		$next['maxBatchEntries'] = max( 0, min( 1000, absint( $body['maxBatchEntries'] ) ) );
	}
	if ( array_key_exists( 'imageWorkers', $body ) ) {
		$next['imageWorkers'] = max( 0, min( 6, absint( $body['imageWorkers'] ) ) );
	}
	if ( array_key_exists( 'clientSide', $body ) ) {
		$next['clientSide'] = (bool) $body['clientSide'];
	}
	if ( array_key_exists( 'autoPopOut', $body ) ) {
		$next['autoPopOut'] = (bool) $body['autoPopOut'];
	}
	foreach ( array( 'clientLogLevel', 'serverLogLevel' ) as $log_key ) {
		if ( array_key_exists( $log_key, $body ) ) {
			$next[ $log_key ] = max( 0, min( 3, absint( $body[ $log_key ] ) ) );
		}
	}

	return $next;
}


function fpig_settings_read_permission() {
	if ( is_user_logged_in() && current_user_can( 'upload_files' ) ) {
		return true;
	}
	return new WP_Error( 'rest_forbidden', __( 'Sorry, you are not allowed to read uploader settings.', 'flying-pigs-uploader' ), array( 'status' => rest_authorization_required_code() ) );
}

function fpig_settings_write_permission() {
	if ( is_user_logged_in() && current_user_can( 'manage_options' ) ) {
		return true;
	}
	return new WP_Error( 'rest_forbidden', __( 'Sorry, you are not allowed to change uploader settings.', 'flying-pigs-uploader' ), array( 'status' => rest_authorization_required_code() ) );
}

const FPIG_FORMATS_OPTION = 'fpig_formats';

function fpig_formats_defaults(): array {
	return array(
		'addWebp'           => true,
		'webpQuality'       => 75,
		'webpEffort'        => 3,
		'discardWebpLarger' => true, // Drop a .webp bigger than its source file.
		'addAvif'           => false,
		'avifQuality'       => 60,
		'avifEffort'        => 0,
		'discardAvifLarger' => true,
		// WebP-only is the default: the base (at the user's own upload dimensions)
		// and every size are written as WebP, and no JPEG/PNG file is uploaded at
		// all. Saves disk and, more to the point, inodes — no duplicate
		// original-format files. Needs addWebp; turn it off to keep the originals.
		'webpSkipSizes'     => array(), // registered sizes that get no WebP companion (Sizes panel); the original always does
		'avifSkipSizes'     => array(),
	);
}

function fpig_get_formats_settings(): array {
	$stored = get_option( FPIG_FORMATS_OPTION );
	$settings = wp_parse_args( is_array( $stored ) ? $stored : array(), fpig_formats_defaults() );
	if ( ! defined( 'FPIG_PRO_BUILD' ) ) {
		unset( $settings['webpOnly'] ); // pro-key: a Pro setting this plugin does not have (a site that ran Pro may still store it)
	}
	return $settings;
}

function fpig_sanitize_formats( array $body, array $current ): array {
	$next = $current;

	foreach ( array( 'addWebp', 'addAvif', 'discardWebpLarger', 'discardAvifLarger' ) as $flag ) {
		if ( array_key_exists( $flag, $body ) ) {
			$next[ $flag ] = ! empty( $body[ $flag ] );
		}
	}
	foreach ( array( 'webpQuality', 'avifQuality' ) as $q ) {
		if ( array_key_exists( $q, $body ) ) {
			$next[ $q ] = max( 1, min( 100, absint( $body[ $q ] ) ) );
		}
	}
	if ( array_key_exists( 'webpEffort', $body ) ) {
		$next['webpEffort'] = max( 0, min( 6, absint( $body['webpEffort'] ) ) );
	}
	if ( array_key_exists( 'avifEffort', $body ) ) {
		$next['avifEffort'] = max( 0, min( 9, absint( $body['avifEffort'] ) ) );
	}
	foreach ( array( 'webpSkipSizes', 'avifSkipSizes' ) as $skip ) {
		if ( isset( $body[ $skip ] ) && is_array( $body[ $skip ] ) ) {
			$next[ $skip ] = array_values( array_unique( array_filter( array_map( 'strval', $body[ $skip ] ), 'fpig_is_size_name' ) ) );
		}
	}

	return $next;
}

const FPIG_MEDIA_OPTION = 'fpig_media';

/**
 * Media pipeline options (desktop app's MEDIA tab): recompress/resize the
 * original in the browser and PNG→JPG conversion.
 */
function fpig_media_defaults(): array {
	$defaults = array(
		'jpgQuality'       => 82, // JPEG output (sizes; in Pro also the optimised original and PNG→JPG)
		'pngQuality'       => 82, // PNG palette quantisation quality (ignored when pngLossless)
		'autoRotate'       => true,
		/**
		 * This filter is documented in wp-includes/class-wp-image-editor-imagick.php
		 *
		 * @since 0.11.0
		 */
		'removeMetadata'   => (bool) apply_filters( 'image_strip_meta', true ), // phpcs:ignore WordPress.NamingConventions.PrefixAllGlobals.NonPrefixedHooknameFound -- Core filter, read with core's own default.
		'pngLossless'      => false, // true = keep full colour (no palette quantisation) in PNG output
		// The IPTC "Data Mining" rights statement the browser writes into every
		// file it makes: '' (no statement) | prohibited | prohibited-except-search | allowed.
		// Factory default: no AI training, search indexing allowed.
		'dataMining'       => 'prohibited-except-search',
	);
	// Free: optimize (recompress) and resize the original in the browser.
	$defaults += array(
		'optimizeOriginal' => true, // factory default on: auto rotate, metadata removed (and in Pro, resized to fit 2560×2560)
	);
	$defaults += array(
		'pngToJpg'         => false,
		'pngToJpgAll'      => true, // false = only PNGs without transparency.
		'pngBackground'    => '#ffffff',
	);
	return $defaults;
}

function fpig_get_media_settings(): array {
	$stored = get_option( FPIG_MEDIA_OPTION );
	$stored = is_array( $stored ) ? $stored : array();
	// Settings saved before JPG/PNG quality were split carried one value.
	if ( isset( $stored['optimizeQuality'] ) && ! isset( $stored['jpgQuality'] ) ) {
		$stored['jpgQuality'] = $stored['optimizeQuality'];
		$stored['pngQuality'] = $stored['optimizeQuality'];
	}
	$settings = wp_parse_args( $stored, fpig_media_defaults() );
	if ( ! defined( 'FPIG_PRO_BUILD' ) ) {
		unset( $settings['optimizeWidth'], $settings['optimizeHeight'] ); // pro-key: Pro settings this plugin does not have (a site that ran Pro may still store them)
	}
	return $settings;
}

function fpig_sanitize_media( array $body, array $current ): array {
	$next = $current;

	$flags = array( 'pngLossless', 'autoRotate', 'removeMetadata', 'optimizeOriginal', 'pngToJpg', 'pngToJpgAll' );
	foreach ( $flags as $flag ) {
		if ( array_key_exists( $flag, $body ) ) {
			$next[ $flag ] = ! empty( $body[ $flag ] );
		}
	}
	if ( array_key_exists( 'dataMining', $body ) ) {
		$mining             = sanitize_key( (string) $body['dataMining'] );
		$next['dataMining'] = in_array( $mining, array( 'prohibited', 'prohibited-except-search', 'allowed' ), true ) ? $mining : '';
	}
	foreach ( array( 'jpgQuality', 'pngQuality' ) as $q_key ) {
		if ( array_key_exists( $q_key, $body ) ) {
			$next[ $q_key ] = max( 1, min( 100, absint( $body[ $q_key ] ) ) );
		}
	}
	if ( array_key_exists( 'pngBackground', $body ) ) {
		$color = sanitize_hex_color( (string) $body['pngBackground'] );
		if ( $color ) {
			$next['pngBackground'] = $color;
		}
	}

	return $next;
}

const FPIG_SIZES_OPTION = 'fpig_disabled_sizes';

/**
 * @return string[] Registered size names the uploader should NOT generate.
 */
/** A registered size name as WordPress allows it, case kept (Robo Gallery registers "RoboGalleryPreload"). */
function fpig_is_size_name( $name ): bool {
	return is_string( $name ) && 1 === preg_match( '/^[A-Za-z0-9_.-]{1,100}$/', $name );
}

function fpig_get_disabled_sizes(): array {
	$stored = get_option( FPIG_SIZES_OPTION );
	if ( ! is_array( $stored ) ) {
		return array();
	}
	$registered = array_keys( wp_get_registered_image_subsizes() );
	return array_values( array_intersect( array_filter( array_map( 'strval', $stored ), 'fpig_is_size_name' ), $registered ) );
}

function fpig_settings_get( WP_REST_Request $request ) {
	return rest_ensure_response(
		array(
			'advanced'      => fpig_get_advanced_settings(),
			'formats'       => fpig_get_formats_settings(),
			'media'         => fpig_get_media_settings(),
			'disabledSizes' => fpig_get_disabled_sizes(),
		)
	);
}

function fpig_settings_save( WP_REST_Request $request ) {
	$payload = $request->get_json_params();
	if ( ! is_array( $payload ) ) {
		return new WP_Error( 'fpig_bad_settings', __( 'Settings payload must be JSON.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
	}

	if ( isset( $payload['advanced'] ) && is_array( $payload['advanced'] ) ) {
		update_option( FPIG_ADVANCED_OPTION, fpig_sanitize_advanced( $payload['advanced'], fpig_get_advanced_settings() ), false );
	}

	if ( isset( $payload['formats'] ) && is_array( $payload['formats'] ) ) {
		update_option( FPIG_FORMATS_OPTION, fpig_sanitize_formats( $payload['formats'], fpig_get_formats_settings() ), false );
	}

	if ( isset( $payload['media'] ) && is_array( $payload['media'] ) ) {
		update_option( FPIG_MEDIA_OPTION, fpig_sanitize_media( $payload['media'], fpig_get_media_settings() ), false );
	}

	// Which sizes to make is a Free choice (the Base column), so this save is
	// in both builds: the Free build used to strip it, the response echoed the
	// old list, and every untick snapped back to all sizes.
	if ( isset( $payload['disabledSizes'] ) && is_array( $payload['disabledSizes'] ) ) {
		$registered = array_keys( wp_get_registered_image_subsizes() );
		$disabled   = array_values( array_intersect( array_filter( array_map( 'strval', (array) $payload['disabledSizes'] ), 'fpig_is_size_name' ), $registered ) );
		update_option( FPIG_SIZES_OPTION, $disabled, false );
	}


	return fpig_settings_get( $request );
}

/**
 * Reset the uploader's settings to their factory defaults. Deletes the
 * settings options so the getters regenerate defaults on the next read, and
 * clears this user's saved run options. The Pro license and the free-tier
 * usage counter are left alone — a settings reset is not a de-licence.
 */
function fpig_settings_reset( WP_REST_Request $request ) {
	foreach ( array( FPIG_MEDIA_OPTION, FPIG_FORMATS_OPTION, FPIG_ADVANCED_OPTION, FPIG_SIZES_OPTION ) as $option ) {
		delete_option( $option );
	}
	delete_user_meta( get_current_user_id(), 'fpig_run_options' );
	return fpig_settings_get( $request );
}


/**
 * Per-user run options (Overwrite, file date mode, folder picks…) — user meta,
 * so they follow the login across browsers. Any uploader may save their own.
 */
/**
 * The corn ask: one line under the summary of a run that just proved the
 * plugin, in the free build only. Never on another admin page, never
 * blocking, never an email.
 *
 * Asked ONCE, ever, and only once the plugin has earned the right to ask:
 * a month has passed since the first entry it delivered on this site, and
 * it has put at least FPIG_CORN_MIN_ENTRIES entries in the media library.
 * Being shown is itself the end of it -- "No thanks" and silence both leave
 * it closed, because a second ask is a nag. The link is filterable
 * (fpig_coffee_url) and the page explains all of this.
 */
const FPIG_CORN_OPTION      = 'fpig_corn';
const FPIG_CORN_MIN_ENTRIES = 200;

/** Lifetime entries the pig has delivered here, and when it delivered the first. */
function fpig_corn_earned(): array {
	$stored = get_option( FPIG_CORN_OPTION );
	$stored = is_array( $stored ) ? $stored : array();
	return array(
		'first'   => (int) ( $stored['first'] ?? 0 ),
		'entries' => (int) ( $stored['entries'] ?? 0 ),
	);
}

/** One write per batch, not per photo: a 2,000-file run must not cost 2,000 writes. */
function fpig_corn_record( int $entries ): void {
	if ( $entries < 1 ) {
		return;
	}
	$state             = fpig_corn_earned();
	$state['entries'] += $entries;
	if ( ! $state['first'] ) {
		$state['first'] = time();
	}
	update_option( FPIG_CORN_OPTION, $state, false );
}

function fpig_coffee_state(): array {
	$meta   = get_user_meta( get_current_user_id(), 'fpig_coffee', true );
	$meta   = is_array( $meta ) ? $meta : array();
	$corn   = fpig_corn_earned();
	$earned = $corn['first'] > 0
		&& $corn['first'] <= time() - MONTH_IN_SECONDS
		&& $corn['entries'] >= FPIG_CORN_MIN_ENTRIES;
	$show   = $earned && empty( $meta['dismissed'] ) && empty( $meta['shown'] );
	/**
	 * Filters the address the free build's one corn (donation) ask links to.
	 *
	 * @since 0.11.17
	 *
	 * @param string $url The corn page on the Flying Pigs site.
	 */
	$url = (string) apply_filters( 'fpig_coffee_url', 'https://flying-pigs.wpspeedmeup.com/corn/' );
	return array(
		'url'  => $url,
		'show' => $show,
	);
}

function fpig_coffee_save( WP_REST_Request $request ) {
	$payload = $request->get_json_params();
	$action  = is_array( $payload ) ? (string) ( $payload['action'] ?? '' ) : '';
	$meta    = get_user_meta( get_current_user_id(), 'fpig_coffee', true );
	$meta    = is_array( $meta ) ? $meta : array();
	if ( 'dismiss' === $action ) {
		$meta['dismissed'] = 1;
	} elseif ( 'shown' === $action ) {
		$meta['shown'] = time();
	} else {
		return new WP_Error( 'fpig_bad_coffee', __( 'Unknown action.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
	}
	update_user_meta( get_current_user_id(), 'fpig_coffee', $meta );
	return rest_ensure_response( fpig_coffee_state() );
}

function fpig_get_run_options(): array {
	$stored = get_user_meta( get_current_user_id(), 'fpig_run_options', true );
	return is_array( $stored ) ? $stored : array();
}

function fpig_run_options_save( WP_REST_Request $request ) {
	$payload = $request->get_json_params();
	if ( ! is_array( $payload ) ) {
		return new WP_Error( 'fpig_bad_run_options', __( 'Run options payload must be JSON.', 'flying-pigs-uploader' ), array( 'status' => 400 ) );
	}

	$folders = array();
	foreach ( ( is_array( $payload['folderSel'] ?? null ) ? $payload['folderSel'] : array() ) as $provider => $id ) {
		$folders[ sanitize_key( (string) $provider ) ] = absint( $id );
	}
	$clean = array(
		'fileDateMode' => in_array( $payload['fileDateMode'] ?? '', array( 'current', 'file', 'custom' ), true )
			? $payload['fileDateMode']
			: 'current',
		'customDate'   => preg_match( '/^\d{4}-\d{2}-\d{2}$/', (string) ( $payload['customDate'] ?? '' ) )
			? (string) $payload['customDate']
			: '',
		'setPostDate'  => ! empty( $payload['setPostDate'] ),
		'postDateMode' => in_array( $payload['postDateMode'] ?? '', array( 'current', 'file', 'custom' ), true )
			? $payload['postDateMode']
			: 'current',
		'postCustomDate' => preg_match( '/^\d{4}-\d{2}-\d{2}$/', (string) ( $payload['postCustomDate'] ?? '' ) )
			? (string) $payload['postCustomDate']
			: '',
		'folderSel'    => $folders,
	);
	update_user_meta( get_current_user_id(), 'fpig_run_options', $clean );
	return rest_ensure_response( $clean );
}

add_action(
	'rest_api_init',
	static function () {
		register_rest_route(
			'fpig/v1',
			'/run-options',
			array(
				array(
					'methods'             => WP_REST_Server::CREATABLE,
					'callback'            => 'fpig_run_options_save',
					'permission_callback' => 'fpig_settings_read_permission',
				),
			)
		);
		register_rest_route(
			'fpig/v1',
			'/coffee',
			array(
				array(
					'methods'             => WP_REST_Server::CREATABLE,
					'callback'            => 'fpig_coffee_save',
					'permission_callback' => 'fpig_settings_read_permission',
				),
			)
		);
		register_rest_route(
			'fpig/v1',
			'/settings',
			array(
				array(
					'methods'             => WP_REST_Server::READABLE,
					'callback'            => 'fpig_settings_get',
					'permission_callback' => 'fpig_settings_read_permission',
				),
				array(
					'methods'             => WP_REST_Server::CREATABLE,
					'callback'            => 'fpig_settings_save',
					'permission_callback' => 'fpig_settings_write_permission',
				),
			)
		);
		register_rest_route(
			'fpig/v1',
			'/settings/reset',
			array(
				array(
					'methods'             => WP_REST_Server::CREATABLE,
					'callback'            => 'fpig_settings_reset',
					'permission_callback' => 'fpig_settings_write_permission',
				),
			)
		);
	}
);
