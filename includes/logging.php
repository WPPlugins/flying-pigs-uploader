<?php
/**
 * Server-side logging for support diagnostics.
 *
 * Levels (stored in the advanced settings group as serverLogLevel):
 *   0 Off · 1 Errors · 2 Info (batch summaries) · 3 Verbose (per entry)
 *
 * Lines go to uploads/fpig-logs/fpig-YYYY-MM-DD.log. The directory is denied to
 * the web (htaccess + empty index.php); reading happens through the admin-only
 * REST tail endpoint.
 *
 * GET  /fpig/v1/logs        tail of today's log (admin)
 * POST /fpig/v1/logs/clear  delete all log files (admin)
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

function fpig_log_level(): int {
	$advanced = fpig_get_advanced_settings();
	return max( 0, min( 3, absint( $advanced['serverLogLevel'] ?? 0 ) ) );
}

function fpig_log_dir(): string {
	return trailingslashit( wp_get_upload_dir()['basedir'] ) . 'fpig-logs';
}

function fpig_log_file(): string {
	return trailingslashit( fpig_log_dir() ) . 'fpig-' . gmdate( 'Y-m-d' ) . '.log';
}

/**
 * The whole of one of the plugin's own log files, through WP_Filesystem where
 * it can open without credentials (the usual "direct" method); a plain read
 * otherwise, so the server log stays viewable on hosts that want FTP details.
 */
function fpig_log_read( string $file ): string {
	global $wp_filesystem;
	if ( ! $wp_filesystem instanceof WP_Filesystem_Base ) {
		require_once ABSPATH . 'wp-admin/includes/file.php';
		if ( 'direct' === get_filesystem_method() ) {
			WP_Filesystem();
		}
	}
	if ( $wp_filesystem instanceof WP_Filesystem_Base && $wp_filesystem->exists( $file ) ) {
		return (string) $wp_filesystem->get_contents( $file );
	}
	// phpcs:ignore WordPress.WP.AlternativeFunctions.file_get_contents_file_get_contents -- Local log file this plugin wrote itself, not a URL; WP_Filesystem is not available without credentials here.
	return (string) file_get_contents( $file );
}

/**
 * Write one log line if the configured level allows it.
 *
 * @param int    $level   1 error, 2 info, 3 verbose.
 * @param string $message Single-line message.
 * @param array  $context Optional key=value pairs appended to the line.
 */
function fpig_log( int $level, string $message, array $context = array() ): void {
	if ( fpig_log_level() < $level ) {
		return;
	}

	$dir = fpig_log_dir();
	if ( ! is_dir( $dir ) ) {
		if ( ! wp_mkdir_p( $dir ) ) {
			return;
		}
		// Deny direct web access; reads go through the REST tail endpoint.
		// phpcs:ignore WordPress.WP.AlternativeFunctions.file_system_operations_file_put_contents -- One-time guard files in a dir this plugin owns.
		file_put_contents( $dir . '/.htaccess', "Require all denied\n" );
		// phpcs:ignore WordPress.WP.AlternativeFunctions.file_system_operations_file_put_contents -- One-time guard files in a dir this plugin owns.
		file_put_contents( $dir . '/index.php', "<?php // Silence is golden.\n" );
	}

	$labels = array( 1 => 'ERROR', 2 => 'INFO', 3 => 'DEBUG' );
	$suffix = '';
	foreach ( $context as $key => $value ) {
		$suffix .= ' ' . sanitize_key( $key ) . '=' . ( is_scalar( $value ) ? (string) $value : wp_json_encode( $value ) );
	}

	$line = sprintf(
		"[%s] %s user=%d %s%s\n",
		gmdate( 'Y-m-d H:i:s' ),
		$labels[ $level ] ?? 'INFO',
		get_current_user_id(),
		str_replace( array( "\r", "\n" ), ' ', $message ),
		$suffix
	);

	// phpcs:ignore WordPress.WP.AlternativeFunctions.file_system_operations_file_put_contents -- Append-only log write; WP_Filesystem has no append API.
	file_put_contents( fpig_log_file(), $line, FILE_APPEND | LOCK_EX );
}

function fpig_logs_admin_permission() {
	if ( is_user_logged_in() && current_user_can( 'manage_options' ) ) {
		return true;
	}
	return new WP_Error( 'rest_forbidden', __( 'Sorry, you are not allowed to manage uploader logs.', 'flying-pigs-uploader' ), array( 'status' => rest_authorization_required_code() ) );
}

function fpig_logs_tail( WP_REST_Request $request ) {
	$lines = max( 10, min( 1000, absint( $request['lines'] ?: 200 ) ) );
	$files = glob( trailingslashit( fpig_log_dir() ) . 'fpig-*.log' );

	if ( empty( $files ) ) {
		return rest_ensure_response( array( 'lines' => array(), 'file' => '' ) );
	}

	sort( $files );
	$file = end( $files );

	$content = fpig_log_read( $file );
	$all     = explode( "\n", rtrim( $content, "\n" ) );

	return rest_ensure_response(
		array(
			'file'  => wp_basename( $file ),
			'lines' => array_slice( $all, -$lines ),
		)
	);
}

function fpig_logs_clear( WP_REST_Request $request ) {
	$deleted = 0;
	$dir     = wp_normalize_path( fpig_log_dir() );

	foreach ( (array) glob( trailingslashit( $dir ) . 'fpig-*.log' ) as $file ) {
		// Safety: only regular files directly inside the log directory.
		if ( is_file( $file ) && wp_normalize_path( dirname( $file ) ) === $dir ) {
			if ( wp_delete_file( $file ) ) {
				$deleted++;
			}
		}
	}

	return rest_ensure_response( array( 'deleted' => $deleted ) );
}

add_action(
	'rest_api_init',
	static function () {
		register_rest_route(
			'fpig/v1',
			'/logs',
			array(
				'methods'             => WP_REST_Server::READABLE,
				'callback'            => 'fpig_logs_tail',
				'permission_callback' => 'fpig_logs_admin_permission',
				'args'                => array(
					'lines' => array( 'type' => 'integer' ),
				),
			)
		);

		register_rest_route(
			'fpig/v1',
			'/logs/clear',
			array(
				'methods'             => WP_REST_Server::CREATABLE,
				'callback'            => 'fpig_logs_clear',
				'permission_callback' => 'fpig_logs_admin_permission',
			)
		);
	}
);
