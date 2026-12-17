<?php
/*
Plugin Name: Flying Pigs Uploader
Version: 0.11.119
Description: Bulk media uploads that fly. Every image job runs in your browser with WASM libvips — sub-sizes, EXIF, WebP/AVIF companions — and lands on the server in packed ~25MB batches.
Author: 48hmorris
Plugin URI: https://flying-pigs.wpspeedmeup.com
Requires at least: 6.5
Requires PHP: 7.4
License: GPLv2 or later
License URI: http://www.gnu.org/licenses/gpl-2.0.html
Text Domain: flying-pigs-uploader
*/

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * ARCHITECTURE
 * ============
 * Browser-based replacement for the Desktop Media Uploader app.
 *
 *  - IMAGE WORK: a pool of workers running the bundled wasm-vips build
 *    (vendor/wasm-vips — same libvips engine WP core embeds, raw API) does
 *    EXIF rotation, per registered size resize/crop, watermark compositing,
 *    and WebP/AVIF companion encoding entirely in the browser. Requires
 *    SharedArrayBuffer: a secure context plus cross-origin isolation, which
 *    this plugin provides via COOP/COEP + Document-Isolation-Policy headers
 *    on its own admin page; the vendor files need no headers of their own,
 *    since every worker (the pool's and libvips' own threads) starts from a
 *    blob that inherits the page's policy.
 *    Falls back to core's @wordpress/vips wrapper module, then to classic
 *    server-side uploads when the environment can't run vips at all.
 *
 *  - TRANSPORT (includes/rest-upload.php): desktop-app wire model. Every
 *    file part is a chunk stream; chunk payloads are packed into a few big
 *    buffer form fields and flushed when a batch reaches ~25MB. The server
 *    stages chunks under uploads/fpig-staging and RENAMES completed streams
 *    into the Media Library, writing full attachment metadata in the same
 *    request. Overwrite replaces files in place (stable URLs) and repairs
 *    builder/gallery/cache references inline (includes/overwrite-repair.php).
 *
 *  - SETTINGS (includes/settings.php): watermark, per-size enable, WebP/AVIF
 *    companions, and throttling (timeout, IO rate, files/sec, pause cycle,
 *    batch budget overrides), persisted in options, admin-gated via REST.
 */

const FPIG_VERSION = '0.11.119';

require_once plugin_dir_path( __FILE__ ) . 'includes/settings.php';
require_once plugin_dir_path( __FILE__ ) . 'includes/logging.php';
require_once plugin_dir_path( __FILE__ ) . 'includes/host.php';
require_once plugin_dir_path( __FILE__ ) . 'includes/rest-upload.php';

/**
 * WooCommerce's high-performance order storage: this plugin never touches
 * orders, so it is compatible whichever storage a store uses. Declared for
 * the marketplace's compatibility check; a no-op without WooCommerce.
 */
add_action( 'before_woocommerce_init', static function () {
	if ( class_exists( \Automattic\WooCommerce\Utilities\FeaturesUtil::class ) ) {
		\Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility( 'custom_order_tables', __FILE__, true );
	}
} );

/**
 * One-time carry-over from the plugin's earlier name (Client Side Uploader,
 * csu_ prefix): settings, license and usage options are copied to their
 * fpig_ names the first time this version loads on a site that had them.
 */
function fpig_migrate_csu_options(): void {
	if ( get_option( 'fpig_migrated_csu' ) ) {
		return;
	}
	$names = array( 'media', 'formats', 'advanced', 'disabled_sizes' );
	foreach ( $names as $name ) {
		$old = get_option( 'csu_' . $name, null );
		if ( null !== $old && false === get_option( 'fpig_' . $name, false ) ) {
			add_option( 'fpig_' . $name, $old, '', false );
		}
	}
	add_option( 'fpig_migrated_csu', FPIG_VERSION, '', false );
}
add_action( 'plugins_loaded', 'fpig_migrate_csu_options', 1 );

function fpig_admin_menu(): void {
	$hook = add_media_page(
		__( 'Flying Pigs Uploader', 'flying-pigs-uploader' ),
		__( 'Flying Pigs Uploader', 'flying-pigs-uploader' ),
		'upload_files',
		'flying-pigs',
		'fpig_render_page'
	);

	if ( $hook ) {
		add_action( 'load-' . $hook, 'fpig_send_isolation_headers' );
		add_action( 'load-' . $hook, 'fpig_disable_core_auth_check' );
		add_action( 'load-' . $hook, 'fpig_enqueue_assets' );
	}
}

/**
 * Core's "Session expired" dialog re-logs the user in through an iframe of
 * wp-login.php. This page is cross-origin isolated for the wasm workers,
 * and under that policy a framed document must opt in with the same
 * header, which the login page does not — so the dialog opened onto a
 * blank frame. The dialog goes; the heartbeat still reports the login
 * state, and the page shows its own note and pause instead.
 */
function fpig_disable_core_auth_check(): void {
	remove_action( 'admin_enqueue_scripts', 'wp_auth_check_load' );
	remove_action( 'admin_print_footer_scripts', 'wp_auth_check_html', 5 );
}
add_action( 'admin_menu', 'fpig_admin_menu' );

/**
 * Cross-origin isolation for SharedArrayBuffer, required by the vips WASM
 * worker. COEP "credentialless" keeps cross-origin admin assets (gravatars,
 * external images) loadable without CORP headers; Chromium ≥ 96, Firefox ≥ 119.
 * Sent only on this plugin's own page so the rest of wp-admin is untouched.
 */
function fpig_send_isolation_headers(): void {
	if ( headers_sent() ) {
		return;
	}
	header( 'Cross-Origin-Opener-Policy: same-origin' );

	/*
	 * Safari does not implement COEP "credentialless" (and ignores
	 * Document-Isolation-Policy), so it never becomes cross-origin isolated
	 * and falls back to server-side uploads. It does support the stricter
	 * "require-corp" mode, so send that to Safari: the trade-off is that
	 * cross-origin images without CORP headers (e.g. gravatars) won't render
	 * on this one admin page — acceptable for a working vips pipeline.
	 */
	$ua        = isset( $_SERVER['HTTP_USER_AGENT'] ) ? sanitize_text_field( wp_unslash( $_SERVER['HTTP_USER_AGENT'] ) ) : '';
	$is_safari = false !== strpos( $ua, 'Safari/' )
		&& false === strpos( $ua, 'Chrome/' )
		&& false === strpos( $ua, 'Chromium/' )
		&& false === strpos( $ua, 'Edg/' );

	header( 'Cross-Origin-Embedder-Policy: ' . ( $is_safari ? 'require-corp' : 'credentialless' ) );

	// Chromium ≥ 137: process isolation without COEP's subresource/worker
	// header requirements. Browsers that don't know it ignore it and use the
	// COOP/COEP pair above.
	header( 'Document-Isolation-Policy: isolate-and-credentialless' );
}

/**
 * Whether this page load can run the client-side vips pipeline at all: a
 * secure context (HTTPS, or localhost), the same rule core uses. The JS side
 * additionally feature-detects SharedArrayBuffer before deciding.
 *
 * Deliberately not core's wp_is_client_side_media_processing_enabled():
 * that function runs the `wp_client_side_media_processing_enabled` filter,
 * which optimizer plugins (Smush, EWWW) answer with false so that core keeps
 * uploading originals for them to process on the server. This page brings
 * its own engine and its own isolation headers, and hides its uploads from
 * those plugins anyway, so their answer must not switch it off — with Smush
 * active an isolated HTTPS page sat on "needs HTTPS + isolation". A site
 * that really wants the server path has `fpig_client_side_possible`.
 */
function fpig_client_side_possible(): bool {
	$host     = strtolower( (string) strtok( sanitize_text_field( wp_unslash( $_SERVER['HTTP_HOST'] ?? '' ) ), ':' ) );
	$possible = is_ssl() || 'localhost' === $host || '.localhost' === substr( $host, -10 );

	/**
	 * Filters whether the Flying Pigs page may process images in the browser.
	 *
	 * @since 0.11.91
	 *
	 * @param bool $possible True in a secure context (HTTPS or localhost).
	 */
	return (bool) apply_filters( 'fpig_client_side_possible', $possible );
}

/**
 * A cache-busting version for one of this plugin's assets: the plugin version
 * plus the file's modification time, so the URL changes whenever the file
 * does (a re-upload at the same version, a hotfix) and never runs stale
 * under a host's day-long .js caching.
 */
function fpig_asset_version( string $path ): string {
	$mtime = is_readable( $path ) ? (int) filemtime( $path ) : 0;
	return FPIG_VERSION . ( $mtime ? '.' . $mtime : '' );
}

/**
 * The engine's files, versioned: the page fetches them once and every
 * worker starts from blobs of them (see ensureEngineFiles in app.js), so
 * the files need no headers or MIME types of their own on any host.
 */
function fpig_vips_file_url( string $file ): string {
	return add_query_arg( 'ver', fpig_asset_version( __DIR__ . '/vendor/wasm-vips/' . $file ), plugins_url( 'vendor/wasm-vips/' . $file, __FILE__ ) );
}

function fpig_enqueue_assets(): void {
	// Classic packages the module reads from window.wp (classic scripts run
	// before deferred modules, so window.wp is populated in time).
	// heartbeat carries the login state (wp-auth-check) the page watches.
	foreach ( array( 'wp-element', 'wp-api-fetch', 'wp-i18n', 'wp-media-utils', 'wp-components', 'heartbeat' ) as $handle ) {
		wp_enqueue_script( $handle );
	}
	// Block-editor component library (wp.components) for the settings panels.
	wp_enqueue_style( 'wp-components' );

	// The app is a script module so it can import core's @wordpress/vips
	// worker through the import map. Declaring the dependency as dynamic
	// keeps the WASM out of the critical path until the first image.
	// Core registers that module only from 7.1 (client-side media
	// processing), and WordPress 6.9+ silently prints NOTHING for a module
	// whose declared dependency is not registered — a blank uploader page on
	// every 6.9 and 7.0 site (seen on a 7.0.4 site, Sept 2026). So the
	// dependency is declared only where it exists; the app boots its own
	// bundled worker either way.
	$modules   = wp_script_modules();
	$core_vips = method_exists( $modules, 'get_registered' )
		? null !== $modules->get_registered( '@wordpress/vips/worker' ) // 6.9+: ask; a missing dependency would print nothing
		: true; // 6.5–6.8: a missing dependency is skipped, so declaring it is harmless
	$module_deps = $core_vips
		? array(
			array(
				'id'     => '@wordpress/vips/worker',
				'import' => 'dynamic',
			),
		)
		: array();
	// The module is versioned by FPIG_VERSION, so a released build busts the
	// browser cache on every version. Between releases, though, edits to app.js
	// keep the same version and can serve stale from cache. On a non-production
	// site (or with WP_DEBUG on) fall to the file's mtime so each save is
	// fetched fresh whenever the file changes, not only on a version bump:
	// hosts cache .js for a day, and a plugin re-uploaded at the same version
	// (a QA zip, a hotfix) must not run last time's module or engine worker.
	$app_path = __DIR__ . '/js/app.js';
	$app_ver  = fpig_asset_version( $app_path );
	wp_register_script_module(
		'flying-pigs/app',
		plugins_url( 'js/app.js', __FILE__ ),
		$module_deps,
		$app_ver
	);
	wp_enqueue_script_module( 'flying-pigs/app' );

	// Settings for the module, printed via a classic handle it reads at boot.
	wp_register_script( 'fpig-boot', false, array(), FPIG_VERSION, true );
	wp_enqueue_script( 'fpig-boot' );


	// Same values core exposes in the REST index for client-side processing.
	/** This filter is documented in wp-admin/includes/image.php */
	// Core's "-scaled" copy is deliberately off: the user caps dimensions
	// with Optimize Original's Resize Image instead, and a scaled main file
	// also broke overwrite lookups by basename. 0 = the client never makes one.
	$threshold = 0;
	// The three core filters below are read with core's own defaults so the
	// browser-side result matches what WordPress would have produced.
	/**
	 * This filter is documented in wp-includes/class-wp-image-editor-imagick.php
	 *
	 * @since 0.11.0
	 */
	$strip_meta = (bool) apply_filters( 'image_strip_meta', true ); // phpcs:ignore WordPress.NamingConventions.PrefixAllGlobals.NonPrefixedHooknameFound -- Core filter.
	/**
	 * This filter is documented in wp-includes/class-wp-image-editor-imagick.php
	 *
	 * @since 0.11.0
	 */
	$max_bit_depth = (int) apply_filters( 'image_max_bit_depth', 16, 16 ); // phpcs:ignore WordPress.NamingConventions.PrefixAllGlobals.NonPrefixedHooknameFound -- Core filter.
	/**
	 * This filter is documented in wp-admin/includes/media.php
	 *
	 * @since 0.11.0
	 */
	$default_quality = (int) apply_filters( 'wp_editor_set_quality', 82, 'image/jpeg' ); // phpcs:ignore WordPress.NamingConventions.PrefixAllGlobals.NonPrefixedHooknameFound -- Core filter.

	wp_add_inline_script(
		'fpig-boot',
		'window.fpigSettings = ' . wp_json_encode(
			array(
				'version'               => FPIG_VERSION,
				'clientSidePossible'    => fpig_client_side_possible(),
				'allowedMimeTypes'      => get_allowed_mime_types(),
				'maxUploadFileSize'     => wp_max_upload_size(),
				// Batch POST target for the XHR upload path (progress events).
				'uploadUrl'             => rest_url( 'fpig/v1/upload' ),
				'restNonce'             => wp_create_nonce( 'wp_rest' ),
				'allImageSizes'         => wp_get_registered_image_subsizes(),
				'bigImageSizeThreshold' => $threshold,
				'imageStripMeta'        => $strip_meta,
				'imageMaxBitDepth'      => $max_bit_depth,
				'imageDefaultQuality'   => $default_quality,
				// Batch flush limits. Bytes: the desktop app's 25MB target,
				// bounded by what one POST can actually carry here. Fields:
				// PHP discards file fields beyond max_file_uploads.
				'maxBatchBytes'         => min( 25 * MB_IN_BYTES, (int) ( wp_max_upload_size() * 0.9 ) ),
				'maxBatchFiles'         => max( 1, (int) ini_get( 'max_file_uploads' ) - 2 ),
				'maxBatchItems'         => 25,
				// Bundled wasm-vips worker (raw libvips API), the module it
				// loads and the two wasm binaries: fetched once by the page,
				// which starts every worker from blobs of them.
				'vipsWorkerUrl'         => fpig_vips_file_url( 'fpig-vips-worker.js' ),
				'vipsModuleUrl'         => fpig_vips_file_url( 'vips-es6.js' ),
				'vipsBaseUrl'           => plugins_url( 'vendor/wasm-vips/', __FILE__ ),
				'vipsFiles'             => array(
					'vips.wasm'      => fpig_vips_file_url( 'vips.wasm' ),
					'vips-heif.wasm' => fpig_vips_file_url( 'vips-heif.wasm' ),
				),
				// Seven-segment font for the run timer (DSEG, SIL OFL 1.1; the desktop app's clock font).
				'markUrl'               => plugins_url( 'assets/brand/flying-pigs-mark.svg', __FILE__ ),
				// Pig-pilot scenes: loading cargo in the empty drop zone, taking off on Upload complete.
				'cargoUrl'              => plugins_url( 'assets/brand/flying-pigs-cargo.svg', __FILE__ ),
				'doneUrl'               => plugins_url( 'assets/brand/flying-pigs-done.svg', __FILE__ ),
				// Delivery capability test: the browser fetches this JPG; if the
				// server's .htaccess rewrite works it comes back as image/webp.
				'deliveryTestUrl'       => fpig_delivery_test_url(),
				'dsegFontUrl'           => plugins_url( 'vendor/dseg/DSEG7ClassicMini-Bold.woff2', __FILE__ ),
				// The wordmark face, for the watermark maker (Fredoka SemiBold, SIL OFL 1.1).
				'fredokaFontUrl'        => plugins_url( 'vendor/fredoka/Fredoka-SemiBold.woff2', __FILE__ ),
				// Active media-folder plugin (FileBird, or an attachment
				// folder taxonomy like MLA/HappyFiles), null when none.
				'folders'               => fpig_get_media_folders(),
				// This user's saved run options (overwrite, dates, folders).
				'runOptions'            => fpig_get_run_options(),
				'wooPresent'            => class_exists( 'WooCommerce' ), // Free shows the photos-to-products stand-in only when it would mean something
				'advanced'              => fpig_get_advanced_settings(),
				// What the pig sees: server, PHP limits, proxies, image tools, other plugins; one value (max_input_time) caps the batch.
				'host'                  => fpig_host_facts(),
				// Who, if anyone, serves the WebP/AVIF sidecars the pig writes.
				'delivery'              => fpig_delivery_status(),
				'coffee'                => defined( 'FPIG_PRO_BUILD' ) ? null : fpig_coffee_state(),
				'formats'               => fpig_get_formats_settings(),
				'media'                 => fpig_get_media_settings(),
				'disabledSizes'         => fpig_get_disabled_sizes(),
				'canManageSettings'     => current_user_can( 'manage_options' ),
			)
		) . ';',
		'before'
	);
}

function fpig_render_page(): void {
	?>
	<div class="wrap">
		<h1 class="screen-reader-text"><?php esc_html_e( 'Flying Pigs Uploader', 'flying-pigs-uploader' ); ?></h1>
		<div id="fpig-root"></div>
	</div>
	<?php
}
