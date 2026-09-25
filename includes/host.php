<?php
/**
 * What the pig sees: facts about this site that bear on uploads, read from
 * PHP, the server environment, the plugin list and .htaccess. No external
 * calls. Every line is a fact or a fixed rule; nothing here adapts. Shown
 * in Advanced → Host, logged at the start of every run, and one value,
 * max_input_time, caps the batch so it arrives before PHP gives up on it.
 *
 * @package FlyingPigs
 */

defined( 'ABSPATH' ) || exit;

/**
 * Bytes from a php.ini shorthand value (128M, 2G); -1/0 mean no limit.
 */
function fpig_ini_bytes( string $value ): int {
	$value = trim( $value );
	if ( '' === $value || '-1' === $value ) {
		return 0;
	}
	return (int) wp_convert_hr_to_bytes( $value );
}

/**
 * Run $fn with the pig's uploads hidden from image-optimizer plugins.
 *
 * Optimizers take their turn "on upload" from WordPress hooks: the
 * generate-metadata filter (where WordPress derives sizes — nearly every
 * optimizer hooks it), the update-metadata filter (EWWW and friends catch
 * writes there too), the add_attachment action (queue-based ones), and the
 * image_editor_output_format filter (site-wide JPEG→WebP/AVIF re-encoding).
 * A pig's files land final, already optimized in the browser, so for the
 * span of $fn:
 *
 * - wp_generate_attachment_metadata, image_editor_output_format and
 *   image_make_intermediate_size are cleared entirely (as the Me Up plugin
 *   does): anything on them is deriving from the image, which is exactly
 *   what should not happen again.
 * - wp_update_attachment_metadata and add_attachment keep their other
 *   callbacks — offload plugins, folder plugins, cache invalidation — and
 *   lose only the ones that belong to an optimizer, matched broadly by the
 *   plugin they come from (function or class name, or the file a closure
 *   lives in): any name with optim/compress/webp/avif/smush/ewww/shortpixel/
 *   imagify/tinypng/kraken/… in it.
 *
 * Everything is put back afterwards. Bulk and background optimizers that
 * scan the library later are out of reach and can still touch the files.
 *
 * @param callable $fn What to run. Its return value is returned.
 * @return mixed
 */
function fpig_without_optimizers( callable $fn ) {
	global $wp_filter;
	$cleared = array();
	foreach ( array( 'wp_generate_attachment_metadata', 'image_editor_output_format', 'image_make_intermediate_size' ) as $hook ) {
		if ( isset( $wp_filter[ $hook ] ) && $wp_filter[ $hook ] instanceof WP_Hook ) {
			$cleared[ $hook ] = clone $wp_filter[ $hook ];
			remove_all_filters( $hook );
		}
	}
	$lifted = array();
	foreach ( array( 'wp_update_attachment_metadata', 'add_attachment' ) as $hook ) {
		if ( empty( $wp_filter[ $hook ] ) || ! ( $wp_filter[ $hook ] instanceof WP_Hook ) ) {
			continue;
		}
		foreach ( $wp_filter[ $hook ]->callbacks as $priority => $callbacks ) { // a copy: removing while iterating is safe
			foreach ( $callbacks as $callback ) {
				if ( fpig_is_optimizer_callback( $callback['function'] ) ) {
					$lifted[] = array( $hook, $callback['function'], $priority, $callback['accepted_args'] );
					remove_filter( $hook, $callback['function'], $priority );
				}
			}
		}
	}
	try {
		return $fn();
	} finally {
		foreach ( $lifted as $entry ) {
			add_filter( $entry[0], $entry[1], $entry[2], $entry[3] );
		}
		foreach ( $cleared as $hook => $saved ) {
			$wp_filter[ $hook ] = $saved;
		}
	}
}

/**
 * Does this hook callback belong to an image-optimizer plugin? Matched by
 * the code it comes from, broadly: optimizer plugins name themselves.
 *
 * @param mixed $function The callback as registered.
 */
function fpig_is_optimizer_callback( $function ): bool {
	$name = '';
	if ( is_string( $function ) ) {
		$name = $function;
	} elseif ( is_array( $function ) && isset( $function[0], $function[1] ) ) {
		$name = ( is_object( $function[0] ) ? get_class( $function[0] ) : (string) $function[0] ) . '::' . (string) $function[1];
	} elseif ( $function instanceof Closure ) {
		try {
			$name = (string) ( new ReflectionFunction( $function ) )->getFileName();
		} catch ( Throwable $e ) {
			$name = '';
		}
	}
	/**
	 * Filters the pattern that marks a hook callback as an image optimizer's.
	 *
	 * @param string $pattern A PCRE pattern, matched case-insensitively against the callback's function/class name or file.
	 */
	$pattern = (string) apply_filters( 'fpig_optimizer_callback_pattern', '/optim|compress|webp|avif|smush|ewww|shortpixel|imagify|tinify|tinypng|kraken|imagerecycle|resmush|cheetaho|megaoptim|litespeed|nitropack|converter.?for.?media|robin.?image/i' );
	return '' !== $name && 1 === preg_match( $pattern, $name );
}

/**
 * Plugins that touch uploads, by slug, with what they do to a pig's work.
 *
 * @return array<string,array{name:string,note:string}>
 */
function fpig_host_plugin_notes(): array {
	return array(
		'ewww-image-optimizer'        => array( 'name' => 'EWWW Image Optimizer', 'note' => __( 'its on-upload optimization is kept away from the pig\'s uploads (they land final); its bulk optimizer would still recompress them later, so leave that tool alone for what the pig wrote', 'flying-pigs-uploader' ) ),
		'shortpixel-image-optimiser'  => array( 'name' => 'ShortPixel', 'note' => __( 'its on-upload optimization is kept away from the pig\'s uploads (they land final); its bulk optimizer would still recompress them later', 'flying-pigs-uploader' ) ),
		'wp-smushit'                  => array( 'name' => 'Smush', 'note' => __( 'its automatic smush is kept away from the pig\'s uploads (they land final); its bulk smush would still recompress them later', 'flying-pigs-uploader' ) ),
		'imagify'                     => array( 'name' => 'Imagify', 'note' => __( 'its auto-optimize is kept away from the pig\'s uploads (they land final); its bulk optimizer would still recompress them later', 'flying-pigs-uploader' ) ),
		'optimole-wp'                 => array( 'name' => 'Optimole', 'note' => __( 'serves images through its own CDN and may replace the pig\'s WebP/AVIF companions', 'flying-pigs-uploader' ) ),
		'webp-express'                => array( 'name' => 'WebP Express', 'note' => __( 'makes its own WebP files; the pig already makes them in the browser', 'flying-pigs-uploader' ) ),
		'disable-generate-thumbnails' => array( 'name' => 'Disable Generate Thumbnails', 'note' => __( 'removes sizes from the list the pig makes; the Sizes panel shows what is left', 'flying-pigs-uploader' ) ),
		'wordfence'                   => array( 'name' => 'Wordfence', 'note' => __( 'its rate limiting can block a burst of batch requests; raise the limits for logged-in users if a run sees 503s', 'flying-pigs-uploader' ) ),
		'stopbadbots'                 => array( 'name' => 'Stop Bad Bots', 'note' => __( 'may rate-limit REST requests; whitelist logged-in users if a run sees blocks', 'flying-pigs-uploader' ) ),
		'litespeed-cache'             => array( 'name' => 'LiteSpeed Cache', 'note' => __( 'its image optimization queues uploads for its own service; leave it off for files the pig already optimized', 'flying-pigs-uploader' ) ),
	);
}

/**
 * Hosting-company fingerprints: a plugin slug or a constant, for context only.
 *
 * @return array<string,string> label => how it was seen
 */
function fpig_host_fingerprints( array $active ): array {
	$seen = array();
	$by_plugin = array(
		'bluehost-wordpress-plugin' => 'Bluehost',
		'wp-plugin-bluehost'        => 'Bluehost',
		'sg-cachepress'             => 'SiteGround',
		'gd-system-plugin'          => 'GoDaddy',
		'hostinger'                 => 'Hostinger',
		'breeze'                    => 'Cloudways',
		'a2-optimized-wp'           => 'A2 Hosting',
		'instawp-connect'           => 'InstaWP',
		'wpengine-common'           => 'WP Engine',
		'kinsta-mu-plugins'         => 'Kinsta',
	);
	foreach ( $by_plugin as $slug => $label ) {
		if ( in_array( $slug, $active, true ) ) {
			$seen[ $label ] = 'plugin';
		}
	}
	if ( defined( 'WPE_APIKEY' ) || getenv( 'IS_WPE' ) ) {
		$seen['WP Engine'] = 'environment';
	}
	if ( defined( 'KINSTAMU_VERSION' ) ) {
		$seen['Kinsta'] = 'environment';
	}
	$host = (string) ( $_SERVER['SERVER_NAME'] ?? '' ); // phpcs:ignore WordPress.Security.ValidatedSanitizedInput
	$node = (string) gethostname();
	foreach ( array( 'bluehost' => 'Bluehost', 'hostgator' => 'HostGator', 'siteground' => 'SiteGround', 'dreamhost' => 'DreamHost', 'instawp' => 'InstaWP', 'wpengine' => 'WP Engine', 'kinsta' => 'Kinsta' ) as $needle => $label ) {
		if ( false !== stripos( $host, $needle ) || false !== stripos( $node, $needle ) ) {
			$seen[ $label ] = isset( $seen[ $label ] ) ? $seen[ $label ] : 'hostname';
		}
	}
	return $seen;
}

/**
 * The .htaccess lines that bear on uploads, from the site root.
 *
 * @return string[] human lines
 */
function fpig_host_htaccess_notes(): array {
	$notes = array();
	$file  = ABSPATH . '.htaccess';
	if ( ! is_readable( $file ) ) {
		return $notes;
	}
	$text = (string) file_get_contents( $file ); // phpcs:ignore WordPress.WP.AlternativeFunctions.file_get_contents_file_get_contents
	if ( preg_match( '/^\s*LimitRequestBody\s+(\d+)/mi', $text, $m ) ) {
		$notes[] = sprintf( /* translators: %s: configured LimitRequestBody size */ __( 'LimitRequestBody %s in .htaccess caps every request', 'flying-pigs-uploader' ), size_format( (int) $m[1] ) );
	}
	if ( preg_match_all( '/^\s*php_(?:value|flag)\s+(upload_max_filesize|post_max_size|max_input_time|max_execution_time|memory_limit)\s+(\S+)/mi', $text, $m, PREG_SET_ORDER ) ) {
		foreach ( $m as $line ) {
			$notes[] = sprintf( '.htaccess sets %1$s = %2$s', $line[1], $line[2] );
		}
	}
	if ( preg_match( '/SecRuleEngine\s+On|SecFilterEngine\s+On/i', $text ) ) {
		$notes[] = __( 'mod_security is switched on in .htaccess; its body inspection can reject large batches', 'flying-pigs-uploader' );
	}
	return array_values( array_unique( $notes ) ); // Bluehost repeats its php_value block several times
}

/**
 * The report: facts, each a short line, plus warnings that deserve a look
 * before the first run, plus the raw values the client uses for rules.
 *
 * @return array{facts:string[],warnings:string[],limits:array<string,int>}
 */
function fpig_host_facts(): array {
	$facts    = array();
	$warnings = array();

	// Server and the way in.
	$software = (string) ( $_SERVER['SERVER_SOFTWARE'] ?? '' ); // phpcs:ignore WordPress.Security.ValidatedSanitizedInput
	$protocol = (string) ( $_SERVER['SERVER_PROTOCOL'] ?? '' ); // phpcs:ignore WordPress.Security.ValidatedSanitizedInput
	$facts[]  = sprintf( /* translators: 1: server software, 2: HTTP protocol, 3: PHP version, 4: server API */ __( 'Server: %1$s, %2$s, PHP %3$s via %4$s', 'flying-pigs-uploader' ), $software ? sanitize_text_field( $software ) : __( 'unknown', 'flying-pigs-uploader' ), $protocol ? sanitize_text_field( $protocol ) : '', PHP_VERSION, php_sapi_name() );
	if ( ! empty( $_SERVER['HTTP_CF_RAY'] ) ) {
		$facts[] = __( 'Cloudflare in front: requests are capped at 100 MB by its proxy', 'flying-pigs-uploader' );
	} elseif ( ! empty( $_SERVER['HTTP_X_FORWARDED_FOR'] ) || ! empty( $_SERVER['HTTP_X_FORWARDED_PROTO'] ) ) {
		$facts[] = __( 'A proxy or load balancer sits in front of PHP', 'flying-pigs-uploader' );
	}

	// PHP limits.
	$limits = array(
		'post_max_size'       => fpig_ini_bytes( (string) ini_get( 'post_max_size' ) ),
		'upload_max_filesize' => fpig_ini_bytes( (string) ini_get( 'upload_max_filesize' ) ),
		'max_file_uploads'    => (int) ini_get( 'max_file_uploads' ),
		'max_input_time'      => (int) ini_get( 'max_input_time' ),
		'max_execution_time'  => (int) ini_get( 'max_execution_time' ),
		'memory_limit'        => fpig_ini_bytes( (string) ini_get( 'memory_limit' ) ),
		'max_input_vars'      => (int) ini_get( 'max_input_vars' ),
	);
	$facts[] = sprintf(
		/* translators: 1: post_max_size, 2: upload_max_filesize, 3: max file uploads per request, 4: max_input_time, 5: max_execution_time, 6: memory_limit */ __( 'PHP limits: post %1$s, file %2$s, %3$d files per request, input time %4$s, execution %5$s, memory %6$s', 'flying-pigs-uploader' ),
		$limits['post_max_size'] ? size_format( $limits['post_max_size'] ) : __( 'none', 'flying-pigs-uploader' ),
		$limits['upload_max_filesize'] ? size_format( $limits['upload_max_filesize'] ) : __( 'none', 'flying-pigs-uploader' ),
		$limits['max_file_uploads'],
		$limits['max_input_time'] > 0 ? $limits['max_input_time'] . ' s' : __( 'unlimited', 'flying-pigs-uploader' ),
		$limits['max_execution_time'] > 0 ? $limits['max_execution_time'] . ' s' : __( 'unlimited', 'flying-pigs-uploader' ),
		$limits['memory_limit'] ? size_format( $limits['memory_limit'] ) : __( 'unlimited', 'flying-pigs-uploader' )
	);
	if ( ! filter_var( ini_get( 'file_uploads' ), FILTER_VALIDATE_BOOLEAN ) ) {
		$warnings[] = __( 'PHP has file_uploads off: nothing can be uploaded until the host turns it on.', 'flying-pigs-uploader' );
	}
	if ( $limits['max_input_time'] > 0 && $limits['max_input_time'] < 120 ) {
		$warnings[] = sprintf( /* translators: %d: max_input_time in seconds */ __( 'max_input_time is %d s: PHP drops a request whose body takes longer to arrive. Batches are capped so they land in time on this site\'s measured lane speed; raising it in php.ini or .htaccess lets batches grow on a slow lane.', 'flying-pigs-uploader' ), $limits['max_input_time'] );
	}
	if ( $limits['memory_limit'] && $limits['memory_limit'] < 128 * MB_IN_BYTES ) {
		$warnings[] = sprintf( /* translators: %s: memory_limit value */ __( 'memory_limit is %s: big batches of many entries can run out; 256M is comfortable.', 'flying-pigs-uploader' ), size_format( $limits['memory_limit'] ) );
	}

	// Where the body lands first.
	$tmp = (string) ini_get( 'upload_tmp_dir' );
	if ( '' === $tmp ) {
		$tmp = sys_get_temp_dir();
	}
	$free    = @disk_free_space( $tmp ); // phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged
	$facts[] = sprintf( /* translators: 1: upload temp directory path, 2: free space there */ __( 'Upload temp dir: %1$s, %2$s free', 'flying-pigs-uploader' ), $tmp, false === $free ? __( 'unknown', 'flying-pigs-uploader' ) : size_format( $free ) );
	$upload_dir = wp_get_upload_dir();
	$ufree      = @disk_free_space( $upload_dir['basedir'] ); // phpcs:ignore WordPress.PHP.NoSilencedErrors.Discouraged
	if ( false !== $ufree ) {
		$facts[] = sprintf( /* translators: %s: free space in the uploads directory */ __( 'Uploads dir: %s free (a quota, if the host sets one, is not visible from here)', 'flying-pigs-uploader' ), size_format( $ufree ) );
	}
	$open_basedir = (string) ini_get( 'open_basedir' );
	if ( '' !== $open_basedir ) {
		$facts[] = sprintf( /* translators: %s: open_basedir value */ __( 'open_basedir: %s', 'flying-pigs-uploader' ), $open_basedir );
	}
	$disabled = array_filter( array_map( 'trim', explode( ',', (string) ini_get( 'disable_functions' ) ) ) );
	$care     = array_intersect( $disabled, array( 'set_time_limit', 'ini_set', 'disk_free_space', 'sys_getloadavg' ) );
	if ( $care ) {
		$facts[] = sprintf( /* translators: %s: comma-separated list of disabled PHP functions */ __( 'Disabled PHP functions that matter here: %s', 'flying-pigs-uploader' ), implode( ', ', $care ) );
	}

	// Image side, for the server-made path (browser processing off) and companions.
	$editors = array();
	foreach ( array( 'image/webp' => 'WebP', 'image/avif' => 'AVIF' ) as $mime => $label ) {
		$editors[] = $label . ( wp_image_editor_supports( array( 'mime_type' => $mime ) ) ? ' ✓' : ' ✗' );
	}
	$facts[] = sprintf(
		/* translators: 1: image library name, 2: version note, 3: writable image formats */ __( 'Server image tools: %1$s%2$s; can write %3$s', 'flying-pigs-uploader' ),
		extension_loaded( 'imagick' ) ? 'Imagick' : ( extension_loaded( 'gd' ) ? 'GD' : __( 'none', 'flying-pigs-uploader' ) ),
		( extension_loaded( 'imagick' ) && extension_loaded( 'gd' ) ) ? ' + GD' : '',
		implode( ', ', $editors )
	);

	// Other plugins that touch uploads, and who the host is.
	$active = array();
	foreach ( (array) get_option( 'active_plugins', array() ) as $file ) {
		$active[] = dirname( (string) $file );
	}
	if ( is_multisite() ) {
		foreach ( array_keys( (array) get_site_option( 'active_sitewide_plugins', array() ) ) as $file ) {
			$active[] = dirname( (string) $file );
		}
	}
	$notes = fpig_host_plugin_notes();
	foreach ( $active as $slug ) {
		if ( isset( $notes[ $slug ] ) ) {
			$warnings[] = $notes[ $slug ]['name'] . ': ' . $notes[ $slug ]['note'] . '.';
		}
	}
	$who = fpig_host_fingerprints( $active );
	if ( $who ) {
		$facts[] = sprintf( /* translators: %s: comma-separated list of detected hosts */ __( 'Host: %s', 'flying-pigs-uploader' ), implode( ', ', array_keys( $who ) ) );
	}
	foreach ( fpig_host_htaccess_notes() as $line ) {
		$facts[] = $line;
	}

	return array(
		'facts'    => $facts,
		'warnings' => $warnings,
		'limits'   => $limits,
	);
}

/**
 * Next-gen (WebP/AVIF) delivery detection.
 *
 * Flying Pigs writes the sidecar files (photo.jpg.webp) but never serves them
 * — that stays a delivery plugin's or the server's job. This reports whether
 * an installed plugin is already handling delivery, so the Delivery panel can
 * say who, or guide the user to set it up when nothing is.
 *
 * Each plugin is read through its OWN API/constant where possible so the
 * check survives version changes; dedicated delivery plugins count as
 * delivering whenever they are active (that is their whole job).
 *
 * @return array{by:string, candidates:string[]}
 *   by         Display name of a plugin confirmed to be delivering, or ''.
 *   candidates Active delivery-capable plugins whose delivery setting could
 *              not be confirmed from here (the user should check them).
 */
function fpig_delivery_status(): array {
	$by         = '';
	$candidates = array();
	$confirm    = static function ( $name ) use ( &$by ) {
		if ( '' === $by ) {
			$by = $name;
		}
	};

	// ShortPixel Image Optimizer — delivering when its CDN is on (useCDN) or
	// local delivery is set (deliverWebp: 1/2 picture tag, 3 .htaccess).
	if ( defined( 'SHORTPIXEL_IMAGE_OPTIMISER_VERSION' ) ) {
		$sp = function_exists( 'wpSPIO' ) ? wpSPIO()->settings() : null;
		// Read the magic properties into plain vars first: ShortPixel's settings
		// model has __get but no __isset, so empty()/isset() on them straight
		// always read as "unset" whatever the value.
		$sp_deliver = $sp ? $sp->deliverWebp : 0;
		$sp_cdn     = $sp ? $sp->useCDN : false;
		if ( $sp && ( ! empty( $sp_deliver ) || ! empty( $sp_cdn ) ) ) {
			$confirm( 'ShortPixel Image Optimizer' );
		} else {
			$candidates[] = 'ShortPixel Image Optimizer';
		}
	}
	// ShortPixel Adaptive Images — a CDN; active means it is rewriting.
	if ( class_exists( 'ShortPixelAI' ) ) {
		$confirm( 'ShortPixel Adaptive Images' );
	}
	// EWWW Image Optimizer — WebP on means it delivers (rewrite or <picture>).
	if ( defined( 'EWWW_IMAGE_OPTIMIZER_VERSION' ) ) {
		if ( function_exists( 'ewww_image_optimizer_get_option' ) && ewww_image_optimizer_get_option( 'ewww_image_optimizer_webp' ) ) {
			$confirm( 'EWWW Image Optimizer' );
		} else {
			$candidates[] = 'EWWW Image Optimizer';
		}
	}
	// Imagify — display_nextgen (older: display_webp).
	if ( defined( 'IMAGIFY_VERSION' ) ) {
		if ( function_exists( 'get_imagify_option' ) && ( get_imagify_option( 'display_nextgen' ) || get_imagify_option( 'display_webp' ) ) ) {
			$confirm( 'Imagify' );
		} else {
			$candidates[] = 'Imagify';
		}
	}
	// WebP Express — a dedicated delivery plugin.
	if ( defined( 'WEBPEXPRESS_PLUGIN' ) ) {
		$confirm( 'WebP Express' );
	}
	// Converter for Media — a dedicated delivery plugin.
	if ( defined( 'WEBPC_VERSION' ) || class_exists( 'WebpConverter\\WebpConverter' ) ) {
		$confirm( 'Converter for Media' );
	}
	// Optimole — a CDN; delivers once connected (has service data).
	if ( class_exists( 'Optml_Main' ) ) {
		$om = get_option( 'optml_settings' );
		if ( is_array( $om ) && ! empty( $om['service_data']['cdn_key'] ) ) {
			$confirm( 'Optimole' );
		} else {
			$candidates[] = 'Optimole';
		}
	}
	// Caches with a WebP option — active, but the toggle is theirs to confirm.
	if ( defined( 'CACHE_ENABLER_VERSION' ) || class_exists( 'Cache_Enabler' ) ) {
		$candidates[] = 'Cache Enabler';
	}
	if ( defined( 'LSCWP_V' ) ) {
		$candidates[] = 'LiteSpeed Cache';
	}
	if ( defined( 'W3TC_VERSION' ) ) {
		$candidates[] = 'W3 Total Cache';
	}
	if ( defined( 'JETPACK_BOOST_VERSION' ) ) {
		$candidates[] = 'Jetpack Boost';
	}

	// A confirmed deliverer makes the "check these" list redundant.
	if ( '' !== $by ) {
		$candidates = array();
	}
	// Did the pig set up delivery itself, and by which method?
	$mode = (string) get_option( 'fpig_delivery_mode', 'off' );
	$self = ( '' === $by ) && ( 'off' !== $mode );
	// Can we write .htaccess here? Apache and LiteSpeed read it; nginx does not.
	$software = isset( $_SERVER['SERVER_SOFTWARE'] ) ? strtolower( (string) $_SERVER['SERVER_SOFTWARE'] ) : ''; // phpcs:ignore WordPress.Security.ValidatedSanitizedInput
	$apache   = ( false !== strpos( $software, 'apache' ) || false !== strpos( $software, 'litespeed' ) );
	return array(
		'by'         => $by,
		'candidates' => array_values( array_unique( $candidates ) ),
		'self'       => $self,
		'method'     => $self ? $mode : '',
		'apache'     => $apache,
	);
}

/**
 * The .htaccess rewrite that serves the sidecar next-gen files (photo.jpg.avif
 * / photo.jpg.webp) when the browser accepts them. Borrowed, near-verbatim,
 * from ShortPixel Image Optimizer's UtilHelper::alterHtaccess (GPLv2), which is
 * the proven ruleset delivery plugins use. Written between our own markers so
 * it never touches WordPress's or another plugin's rules.
 *
 * @return string[] Lines for insert_with_markers().
 */
/**
 * The delivery capability test lives under uploads (uploads/fpig-delivery/):
 * the same rewrite rules "Set up delivery" installs, as that folder's
 * .htaccess, beside test.jpg and its test.jpg.webp / test.jpg.avif sidecars,
 * written on first use (and rewritten whenever the rules change). A plugin
 * package may not ship hidden files, and a folder the plugin owns under
 * uploads is the same pattern the logs use. The page fetches test.jpg with
 * an Accept header and sees what comes back, so the probe proves exactly the
 * rules that will be installed. Returns the URL of test.jpg, or '' when the
 * folder cannot be made.
 */
function fpig_delivery_test_url(): string {
	$uploads = wp_upload_dir();
	if ( ! empty( $uploads['error'] ) ) {
		return '';
	}
	$dir = trailingslashit( $uploads['basedir'] ) . 'fpig-delivery';
	$src = plugin_dir_path( __DIR__ ) . 'assets/delivery/';
	if ( ! is_dir( $dir ) && ! wp_mkdir_p( $dir ) ) {
		return '';
	}
	if ( ! wp_is_writable( $dir ) ) {
		return ''; // nothing to probe with; setup falls back to choosing by server type
	}
	$rules    = implode( "\n", fpig_delivery_rules() ) . "\n";
	$htaccess = $dir . '/.htaccess';
	if ( ! file_exists( $htaccess ) || file_get_contents( $htaccess ) !== $rules ) { // phpcs:ignore WordPress.WP.AlternativeFunctions.file_get_contents_file_get_contents -- plugin-owned file
		if ( file_exists( $htaccess ) && ! wp_is_writable( $htaccess ) ) {
			return '';
		}
		if ( false === file_put_contents( $htaccess, $rules ) ) { // phpcs:ignore WordPress.WP.AlternativeFunctions.file_system_operations_file_put_contents -- plugin-owned file in a folder it made
			return '';
		}
	}
	// The test image and its sidecars, copied when missing and repaired when
	// their size differs from the shipped file (a copy cut short leaves a
	// zero-byte sidecar, which would make the probe say "not served" forever).
	foreach ( array( 'test.jpg', 'test.jpg.webp', 'test.jpg.avif' ) as $name ) {
		$dest = $dir . '/' . $name;
		if ( ! is_readable( $src . $name ) ) {
			return '';
		}
		if ( file_exists( $dest ) && filesize( $dest ) === filesize( $src . $name ) ) {
			continue;
		}
		if ( file_exists( $dest ) && ! wp_is_writable( $dest ) ) {
			return '';
		}
		if ( ! copy( $src . $name, $dest ) ) { // phpcs:ignore WordPress.WP.AlternativeFunctions.file_system_operations_copy -- as above
			return '';
		}
	}
	return trailingslashit( $uploads['baseurl'] ) . 'fpig-delivery/test.jpg';
}

function fpig_delivery_rules(): array {
	$rules = <<<'HTACCESS'
<IfModule mod_rewrite.c>
RewriteEngine On
# AVIF, if the browser accepts it and a sidecar exists (test.jpg.avif or test.avif)
RewriteCond %{HTTP_ACCEPT} image/avif
RewriteCond %{REQUEST_URI} ^(.+)\.(?:jpe?g|png|webp)$
RewriteCond %{DOCUMENT_ROOT}%{REQUEST_URI}.avif -f
RewriteRule ^(.+)$ $1.avif [NC,T=image/avif,E=avif,L]
RewriteCond %{HTTP_ACCEPT} image/avif
RewriteCond %{REQUEST_URI} ^(.+)\.(?:jpe?g|png|webp)$
RewriteCond %{DOCUMENT_ROOT}/%1.avif -f
RewriteRule (.+)\.(?:jpe?g|png|webp)$ $1.avif [NC,T=image/avif,E=avif,L]
# WebP, otherwise
RewriteCond %{HTTP_ACCEPT} image/webp
RewriteCond %{REQUEST_URI} ^(.+)\.(?:jpe?g|png|gif)$
RewriteCond %{DOCUMENT_ROOT}%{REQUEST_URI}.webp -f
RewriteRule ^(.+)$ $1.webp [NC,T=image/webp,E=webp,L]
RewriteCond %{HTTP_ACCEPT} image/webp
RewriteCond %{REQUEST_URI} ^(.+)\.(?:jpe?g|png|gif)$
RewriteCond %{DOCUMENT_ROOT}/%1.webp -f
RewriteRule (.+)\.(?:jpe?g|png|gif)$ $1.webp [NC,T=image/webp,E=webp,L]
</IfModule>
<IfModule mod_headers.c>
Header append Vary Accept env=REDIRECT_avif
Header append Vary Accept env=REDIRECT_webp
</IfModule>
<IfModule mod_mime.c>
AddType image/avif .avif
AddType image/webp .webp
</IfModule>
HTACCESS;
	return explode( "\n", $rules );
}

/**
 * Write (or clear) the delivery rewrite in the site-root .htaccess, between our
 * own "FlyingPigsWebP" markers. Apache/LiteSpeed only.
 *
 * @param bool $on
 * @return true|WP_Error
 */
function fpig_delivery_write_htaccess( bool $on ) {
	require_once ABSPATH . 'wp-admin/includes/misc.php';
	require_once ABSPATH . 'wp-admin/includes/file.php';
	if ( ! function_exists( 'insert_with_markers' ) || ! function_exists( 'get_home_path' ) ) {
		return new WP_Error( 'fpig_delivery_unavailable', __( 'Could not load the .htaccess writer.', 'flying-pigs-uploader' ), array( 'status' => 500 ) );
	}
	$path = get_home_path() . '.htaccess';
	if ( $on && file_exists( $path ) && ! wp_is_writable( $path ) ) {
		return new WP_Error( 'fpig_delivery_perm', __( 'The site .htaccess is not writable.', 'flying-pigs-uploader' ), array( 'status' => 500 ) );
	}
	$ok = insert_with_markers( $path, 'FlyingPigsWebP', $on ? fpig_delivery_rules() : '' );
	if ( false === $ok ) {
		return new WP_Error( 'fpig_delivery_write', __( 'Could not update the site .htaccess.', 'flying-pigs-uploader' ), array( 'status' => 500 ) );
	}
	return true;
}

/**
 * Set the delivery method: 'htaccess' (server rewrite), 'picture' (wrap <img>
 * in <picture> on output), or 'off'. Keeps the .htaccess rules in step.
 *
 * @param string $method
 * @return true|WP_Error
 */
function fpig_delivery_apply( string $method ) {
	if ( 'htaccess' === $method ) {
		$r = fpig_delivery_write_htaccess( true );
		if ( is_wp_error( $r ) ) {
			return $r;
		}
	} else {
		fpig_delivery_write_htaccess( false );
	}
	update_option( 'fpig_delivery_mode', in_array( $method, array( 'htaccess', 'picture' ), true ) ? $method : 'off', false );
	return true;
}

function fpig_delivery_save( WP_REST_Request $request ) {
	$action = (string) $request->get_param( 'action' );
	if ( 'off' === $action ) {
		$result = fpig_delivery_apply( 'off' );
	} elseif ( 'htaccess' === $action || 'picture' === $action ) {
		$result = fpig_delivery_apply( $action );
	} else { // 'auto': choose by server type
		// No loopback self-test: it deadlocks on worker-starved hosts and
		// false-negatives on LiteSpeed (which does not reload .htaccess the
		// instant we write it), so it made setup fail or pick the wrong method.
		// Apache/LiteSpeed read .htaccess; everything else gets the <picture>
		// method, which needs no server config.
		$sw     = isset( $_SERVER['SERVER_SOFTWARE'] ) ? strtolower( (string) $_SERVER['SERVER_SOFTWARE'] ) : ''; // phpcs:ignore WordPress.Security.ValidatedSanitizedInput
		$method = ( false !== strpos( $sw, 'apache' ) || false !== strpos( $sw, 'litespeed' ) ) ? 'htaccess' : 'picture';
		$result = fpig_delivery_apply( $method );
	}
	if ( is_wp_error( $result ) ) {
		return $result;
	}
	return rest_ensure_response( fpig_delivery_status() );
}

/**
 * Method 2: wrap a WordPress-generated <img> in a <picture> offering the AVIF
 * and WebP sidecars, when they exist on disk. Hooks core's own image-tag filters
 * rather than parsing the whole page, so it only touches images WordPress
 * renders and leaves the rest of the HTML alone. Active only in 'picture' mode.
 *
 * @param string $html
 * @return string
 */
function fpig_delivery_picture_wrap( $html ) {
	static $mode = null;
	if ( null === $mode ) {
		$mode = (string) get_option( 'fpig_delivery_mode', 'off' );
	}
	if ( 'picture' !== $mode || is_admin() || false === strpos( (string) $html, '<img' ) || false !== stripos( $html, '<picture' ) ) {
		return $html;
	}
	if ( ! preg_match( '/\ssrc=(["\'])(.+?)\1/i', $html, $m ) ) {
		return $html;
	}
	$up = wp_get_upload_dir();
	if ( 0 !== strpos( $m[2], $up['baseurl'] ) ) {
		return $html; // only our own uploads
	}
	$file    = preg_replace( '/\?.*$/', '', $up['basedir'] . substr( $m[2], strlen( $up['baseurl'] ) ) );
	$sources = '';
	if ( is_readable( $file . '.avif' ) ) {
		$sources .= '<source ' . fpig_delivery_srcset_attr( $html, '.avif' ) . ' type="image/avif">';
	}
	if ( is_readable( $file . '.webp' ) ) {
		$sources .= '<source ' . fpig_delivery_srcset_attr( $html, '.webp' ) . ' type="image/webp">';
	}
	return '' === $sources ? $html : '<picture>' . $sources . $html . '</picture>';
}

/** Build a <source> srcset (or src) attribute, appending $suffix to each URL. */
function fpig_delivery_srcset_attr( string $img, string $suffix ): string {
	if ( preg_match( '/\ssrcset=(["\'])(.+?)\1/i', $img, $m ) ) {
		$out   = preg_replace_callback( '/(\S+)(\s+\d+[wx])/', static function ( $x ) use ( $suffix ) {
			return $x[1] . $suffix . $x[2];
		}, $m[2] );
		$sizes = preg_match( '/\ssizes=(["\'])(.+?)\1/i', $img, $s ) ? ' sizes="' . esc_attr( $s[2] ) . '"' : '';
		return 'srcset="' . esc_attr( $out ) . '"' . $sizes;
	}
	if ( preg_match( '/\ssrc=(["\'])(.+?)\1/i', $img, $m ) ) {
		return 'srcset="' . esc_attr( $m[2] . $suffix ) . '"';
	}
	return 'srcset=""';
}
add_filter( 'wp_content_img_tag', 'fpig_delivery_picture_wrap', 20 );
add_filter( 'wp_get_attachment_image', 'fpig_delivery_picture_wrap', 20 );

add_action(
	'rest_api_init',
	static function () {
		register_rest_route(
			'fpig/v1',
			'/delivery',
			array(
				array(
					'methods'             => WP_REST_Server::CREATABLE,
					'callback'            => 'fpig_delivery_save',
					'permission_callback' => static function () {
						return is_user_logged_in() && current_user_can( 'manage_options' );
					},
				),
			)
		);
	}
);
