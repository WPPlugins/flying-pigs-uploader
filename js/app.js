/**
 * Flying Pigs (Client Side Uploader) — single-round-trip pipeline (script module).
 *
 * Per file: WASM libvips in the browser (core's @wordpress/vips worker module)
 * generates every registered sub-size (never core's "-scaled" copy), then
 * everything ships in ONE multipart POST to /fpig/v1/upload. Overwrite does a
 * lookup first and posts to the same endpoint with attachmentId; the server
 * replaces files, writes metadata, and repairs content URLs inline.
 *
 * The vips access sits behind a small adapter so the core wrapper can later be
 * swapped for a bundled wasm-vips build (watermark/effort/background options)
 * without touching the pipeline.
 *
 * Falls back to classic uploads (server-side sizes) when SharedArrayBuffer is
 * unavailable (insecure context / not cross-origin isolated).
 */
( function () {
	'use strict';

	const wp = window.wp;
	const { createElement: h, Fragment, useState, useEffect, useCallback, useMemo, useRef, createRoot, memo } = wp.element;
	const apiFetch = wp.apiFetch;
	const { __, sprintf } = wp.i18n;
	const settings = window.fpigSettings || {};
	/* Plan and free-tier usage. The server is the truth (usage rides on every
	 * batch response); the page keeps a copy for the badge, the panel and
	 * the gate. Free = up to usage.cap output files a month; past it the run
	 * continues as a plain upload with the processing extras off. */

	// Advanced → Browser processing off: the page uploads originals and
	// WordPress makes the sizes on the server, so the "WordPress way" can be
	// timed on the same page in any browser. The switch takes effect at once:
	// it used to be read at boot only, so flipping it and pressing Start
	// without a reload still ran in the browser.
	const clientSideCapable =
		!! settings.clientSidePossible &&
		!! window.crossOriginIsolated &&
		typeof window.SharedArrayBuffer === 'function';
	let clientSideSwitchedOff = false === ( settings.advanced || {} ).clientSide;
	let clientSideSupported = ! clientSideSwitchedOff && clientSideCapable;
	function setClientSideSwitch( on ) {
		clientSideSwitchedOff = ! on;
		clientSideSupported = on && clientSideCapable;
		window.dispatchEvent( new CustomEvent( 'fpig-clientside' ) ); // the header chip and the options that need the engine redraw
	}

	/* Browser image work is on for this page AND the engine can run on this
	 * device. Options that only the engine can honour (optimize, PNG→JPG,
	 * WebP-only, watermark, overwrite) disable when this is false, with the
	 * reason beside them; what the server can still do (the Sizes panel, JPG
	 * quality, WebP/AVIF companions and their quality) stays open. */
	function engineReady() {
		return clientSideSupported && ! vipsEngineDown;
	}
	function engineOffNote() {
		if ( vipsEngineDown ) {
			return __( 'The browser image engine could not start on this device.' );
		}
		return clientSideSwitchedOff
			? __( 'Browser processing is off (Advanced).' )
			: __( 'This page is not cross-origin isolated.' );
	}

	/* ------------------------------------------------------------------ *
	 * Page styles. Palette and voice carry over from the desktop Media
	 * Uploader app: slate chrome, green stat numbers, steel-blue action color.
	 * ------------------------------------------------------------------ */
	const FPIG_CSS = `
#fpig-root {
	--ink: #1C262E; --ink-2: #27343E; --steel: #51707F; --mist: #F2F5F6;
	--line: #D7DFE3; --text: #243038; --sub: #64767F;
	--accent: #2E6E93; --accent-d: #1F5573;
	--green: #35C06E; --green-d: #1E7A46; --err: #C4402F;
	--mono: ui-monospace, Menlo, Consolas, monospace;
	--display: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen-Sans, Ubuntu, Cantarell, "Helvetica Neue", sans-serif;
	max-width: 1080px; color: var(--text); font-size: 13px;
}
#fpig-root .fpig-masthead {
	display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap;
	padding: 6px 0 14px; margin: 8px 0 16px; border-bottom: 1px solid #ddd;
}
#fpig-root .fpig-masthead-left { display: flex; align-items: center; gap: 10px; }
#fpig-root .fpig-mark { width: 70px; height: 32px; display: block; }
#fpig-root .fpig-wordmark { margin: 0; font-family: Fredoka, "Arial Rounded MT Bold", sans-serif; font-size: 22px; font-weight: 600; line-height: 1.3; color: #3b2230; letter-spacing: -0.01em; }
#fpig-root .fpig-version { font: 500 11px var(--mono); color: #757575; align-self: flex-end; padding-bottom: 4px; }
#fpig-root .fpig-masthead-right { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
#fpig-root .fpig-plan {
	display: inline-flex; align-items: center; font-size: 11px; font-weight: 600; letter-spacing: .04em; line-height: 1;
	padding: 6px 8px; border-radius: 2px; background: #f0f0f0; color: #1e1e1e; white-space: nowrap;
}
#fpig-root .fpig-plan.is-pro { background: #edfaef; color: #1a7a33; }
#fpig-root .fpig-plan.is-capped { background: #fcf0e4; color: #b45309; }
#fpig-root .fpig-chip { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: #757575; white-space: nowrap; }
#fpig-root .fpig-chip i { display: inline-block; width: 8px; height: 8px; border-radius: 999px; background: #1a7a33; }
#fpig-root .fpig-chip--off { color: #b45309; }
#fpig-root .fpig-chip--off i { background: #f0b429; }
#fpig-root .fpig-neterr { position: relative; }
#fpig-root .fpig-neterr-btn.components-button b, #fpig-root .fpig-issues-btn.components-button b { background: #cc1818; color: #fff; border-radius: 999px; padding: 2px 7px; font-size: 11px; margin-left: 8px; font-family: var(--mono); }
#fpig-root .fpig-neterr-list {
	position: absolute; right: 0; top: calc(100% + 8px); z-index: 20; width: min(560px, 90vw); max-height: 280px; overflow: auto;
	background: #fff; color: #1e1e1e; border: 1px solid #ddd; border-radius: 4px; box-shadow: 0 8px 24px rgba(0,0,0,.14);
	padding: 6px 0; font: 12px/1.5 var(--mono); text-align: left;
}
#fpig-root .fpig-neterr-list div { padding: 3px 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#fpig-root .fpig-neterr-list time { color: var(--sub); margin-right: 8px; }
#fpig-root .fpig-runbar .fpig-neterr { margin-left: 4px; }
#fpig-root .fpig-runbar .fpig-neterr-list { left: 0; right: auto; }
#fpig-root .fpig-issues-list div { white-space: normal; }
#fpig-root .fpig-issues-head { color: var(--sub); border-bottom: 1px solid #eee; margin-bottom: 4px; }
#fpig-root .fpig-issues-list .fpig-issues-name { font: inherit; color: #2271b1; margin-right: 8px; text-decoration: none; }
#fpig-root .fpig-issues-list .fpig-issues-name:hover { text-decoration: underline; }
#fpig-root .fpig-drop {
	border: 2px dashed #BFCDD4; background: #fff; border-radius: 10px;
	padding: 30px 22px; text-align: center; transition: border-color .15s ease, background .15s ease;
}
#fpig-root .fpig-drop.is-over { border-color: var(--accent); background: #EAF3F8; }
#fpig-root .fpig-drop-title { font-family: var(--display); font-weight: 700; font-size: 16px; margin: 0 0 4px; color: #33434E; }
#fpig-root .fpig-drop-sub { color: var(--sub); margin: 0 0 16px; }
#fpig-root .fpig-drop-pig { display: block; width: 150px; height: auto; margin: 0 auto 8px; pointer-events: none; }
#fpig-root .fpig-console-pig { float: right; width: 120px; height: auto; margin: 0 0 6px 12px; }
#fpig-root .fpig-settings-wrap { position: relative; }
#fpig-root .fpig-progress {
	position: absolute; top: 34px; left: 50%; transform: translateX(-50%); z-index: 5;
	width: 520px; max-width: calc(100% - 24px); padding: 14px 16px 14px; text-align: center;
	background: rgba(255,255,255,.97); border: 1px solid #ddd; border-radius: 8px; box-shadow: 0 8px 24px rgba(0,0,0,.10);
}
#fpig-root .fpig-progress-title { margin: 0 0 10px; text-align: left; display: flex; align-items: center; justify-content: space-between; }
#fpig-root .fpig-hold-note { margin: -6px 0 10px; font-family: var(--display); font-weight: 700; font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: #b45309; text-align: left; }
#fpig-root .fpig-progress-note--warn .fpig-progress-resume.components-button { flex: none; height: 24px; font-size: 12px; }
#fpig-root .fpig-progress-note--warn { display: flex; align-items: center; justify-content: center; gap: 10px; margin: 0 0 10px; padding: 8px 10px; border-radius: 4px; background: #fcf0e4; color: #7a3e00; font-size: 12px; font-weight: 600; line-height: 1.4; text-align: left; }
#fpig-root .fpig-popout-btn.components-button { height: 20px; font-size: 11px; padding: 0 6px; }
/* The card inside the pop-out window: fills the window instead of floating. */
#fpig-root.fpig-pip { max-width: none; padding: 6px; overflow-anchor: none; }
#fpig-root.fpig-pip .fpig-progress { position: static; transform: none; width: auto; max-width: none; box-shadow: none; padding: 10px 12px; }
/* Resizable window: the chart takes whatever height is left over above
 * the bars and clock, so a taller pop-out means a taller chart. */
#fpig-root.fpig-pip .fpig-progress-chart { height: clamp(44px, calc(100vh - 244px), 480px); }
#fpig-root.fpig-pip .fpig-progress.has-note .fpig-progress-chart { height: clamp(44px, calc(100vh - 300px), 480px); }
#fpig-root.fpig-pip .fpig-progress-note--warn { position: sticky; top: 0; z-index: 1; box-shadow: 0 0 0 4px #fcf0e4; }
#fpig-root.fpig-pip .fpig-progress-title { margin-bottom: 6px; }
#fpig-root.fpig-pip .fpig-progress-legend { margin: 4px 0 8px; }
#fpig-root.fpig-pip .fpig-pip-note { margin: 6px 4px 0; text-align: center; font-size: 11px; color: var(--sub); line-height: 1.4; }
#fpig-root .fpig-progress-why { margin: 0 auto 12px; max-width: 440px; font-size: 12px; line-height: 1.5; color: var(--sub); }
#fpig-root .fpig-chart-wrap { position: relative; }
#fpig-root .fpig-chart-tip {
	position: absolute; top: 6px; transform: translateX(8px); z-index: 2; pointer-events: none; text-align: left;
	background: #1e1e1e; color: #E6EDF2; font: 11px/1.5 var(--mono); padding: 5px 8px; border-radius: 4px; white-space: nowrap;
	box-shadow: 0 3px 10px rgba(0,0,0,.2);
}
#fpig-root .fpig-chart-tip.is-left { transform: translateX(calc(-100% - 8px)); }
#fpig-root .fpig-chart-tip-when { color: #9FB0BE; margin-bottom: 2px; }
#fpig-root .fpig-chart-tip i { display: inline-block; width: 8px; height: 8px; border-radius: 2px; margin-right: 6px; vertical-align: middle; }
#fpig-root .fpig-chart-tip b { color: #fff; }
#fpig-root .fpig-progress-chart { display: block; width: 100%; height: 55px; background: #f6f7f7; border: 1px solid #ddd; border-radius: 4px; }
#fpig-root .fpig-progress-legend { display: flex; justify-content: center; gap: 16px; margin: 6px 0 12px; font-size: 11px; color: var(--sub); }
#fpig-root .fpig-progress-legend span { display: inline-flex; align-items: center; gap: 5px; }
#fpig-root .fpig-progress-legend i { display: inline-block; width: 8px; height: 8px; border-radius: 999px; }
#fpig-root .fpig-legend-process { background: #27338d; }
#fpig-root .fpig-legend-queue { background: #ff6724; }
#fpig-root .fpig-progress-streams { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px 16px; align-items: center; margin: 0 0 10px; }
#fpig-root .fpig-stream { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; height: 18px; opacity: 0; transition: opacity .5s ease; }
#fpig-root .fpig-stream.is-active { opacity: 1; }
#fpig-root .fpig-stream.no-anim .fpig-bar-fill { transition: none; }
#fpig-root .fpig-stream.is-waiting .fpig-bar-fill {
	background-image: repeating-linear-gradient( -45deg, rgba(255,255,255,.35) 0 6px, transparent 6px 12px );
	background-size: 17px 17px; animation: fpig-waiting 1s linear infinite;
}
@keyframes fpig-waiting { from { background-position: 0 0; } to { background-position: 17px 0; } }
#fpig-root .fpig-bar { flex: 1; height: 6px; background: #e0e0e0; border-radius: 999px; overflow: hidden; }
#fpig-root .fpig-bar-fill { height: 100%; border-radius: 999px; background: #3c434a; transition: width .25s linear, background-color 250ms ease; }
/* "Pause every" interval running: bars go amber, as the desktop's do. */
#fpig-root .fpig-progress.is-throttle-paused .fpig-bar-fill { background: #f1c40f; }
#fpig-root .fpig-bar--main { height: 8px; margin: 0 0 8px; }
#fpig-root .fpig-bar--main .fpig-bar-fill { background: var(--wp-admin-theme-color, #3858e9); }
#fpig-root .fpig-stream-size { font: 11px var(--mono); color: var(--sub); white-space: nowrap; min-width: 62px; text-align: left; }
#fpig-root .fpig-progress-text { margin: 0; color: #1e1e1e; font-size: 13px; display: flex; align-items: center; justify-content: center; gap: 12px; }
#fpig-root .fpig-progress--starting { padding: 16px; }
#fpig-root .fpig-start-spinner { width: 14px; height: 14px; border: 2px solid #c9d1d6; border-top-color: #27338d; border-radius: 50%; animation: fpig-spin .8s linear infinite; }
@keyframes fpig-spin { to { transform: rotate(360deg); } }
#fpig-root .fpig-progress-timer {
	display: inline-block; background: #f0f0f0; color: #1e1e1e; padding: 5px 10px; border-radius: 6px;
	font-family: 'DSEG7 Classic Mini', var(--mono);
	font-weight: 700; font-size: 11px; letter-spacing: .06em; font-variant-numeric: tabular-nums;
}
#fpig-root .fpig-staged-note { margin: 14px 0 0; color: var(--sub); }
#fpig-root .fpig-staged-note b { color: var(--text); font-family: var(--mono); }
#fpig-root .fpig-runbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 16px 0 10px; }
/* Action buttons in the desktop Me Up style (marked .fpig-btn-meup): grey-mint
   (#525e64) outline with the theme's material shadow, uppercase, semibold,
   filling with the colour on hover. Disabled stays defined — border, shadow and
   readable text — like the desktop, rather than fading out. */
#fpig-root .components-button.fpig-btn-meup {
  height: 29px; min-height: 29px; padding: 0 11px; border-radius: 3px; box-sizing: border-box;
  background: #fff; border: 1px solid #525e64; color: #525e64;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1), 0 1px 2px rgba(0, 0, 0, 0.18);
  letter-spacing: 0; font-weight: 600; font-size: 12px; line-height: 1.5;
  transition: background-color .12s ease, color .12s ease, border-color .12s ease, box-shadow .12s ease;
}
/* Disabled keeps its outline, shadow and readable text, and shows the
   not-allowed cursor — but pointer-events stay on so hover still fills it, like
   the desktop. Declared before :hover so the hover fill wins on hover. */
#fpig-root .components-button.fpig-btn-meup:disabled,
#fpig-root .components-button.fpig-btn-meup[aria-disabled="true"] {
  background: #fff; color: #8a9296; border-color: #c2c8cb; opacity: 1;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1), 0 1px 2px rgba(0, 0, 0, 0.18);
  cursor: not-allowed; pointer-events: auto;
}
/* Hover fills the hollow button, even when disabled (only the cursor differs).
   Focus fills only when it came from the keyboard (:focus-visible): a mouse
   click leaves the button focused, and :focus kept it filled after the click. */
#fpig-root .components-button.fpig-btn-meup:hover,
#fpig-root .components-button.fpig-btn-meup:focus-visible,
#fpig-root .components-button.fpig-btn-meup:active {
  background: #525e64; color: #FFFFFF; border-color: #525e64;
  box-shadow: 0 3px 6px rgba(0, 0, 0, 0.16), 0 3px 6px rgba(0, 0, 0, 0.22);
}
#fpig-root .fpig-runbar .fpig-btn--start.fpig-btn-meup { padding-left: 22px; padding-right: 22px; }
/* Destructive (Turn off delivery): the same shape in the library's red. */
#fpig-root .components-button.fpig-btn-meup.is-destructive { color: #cc1818; border-color: #cc1818; }
#fpig-root .components-button.fpig-btn-meup.is-destructive:hover,
#fpig-root .components-button.fpig-btn-meup.is-destructive:focus-visible,
#fpig-root .components-button.fpig-btn-meup.is-destructive:active { background: #cc1818; border-color: #cc1818; color: #fff; }
/* Start pre-fills solid the moment a run is ready to fire (files staged, idle,
   nothing blocking) — a clear "go", instead of waiting for hover. */
#fpig-root .components-button.fpig-btn-meup.is-ready {
  background: #525e64; color: #fff; border-color: #525e64;
}
#fpig-root .components-button.fpig-btn-meup.is-ready:hover,
#fpig-root .components-button.fpig-btn-meup.is-ready:focus-visible,
#fpig-root .components-button.fpig-btn-meup.is-ready:active {
  background: #444d52; border-color: #444d52;
}
#fpig-root .fpig-run-note { color: var(--sub); font-style: normal; font-family: var(--mono); font-size: 12px; }
#fpig-root .fpig-run-note--warn { color: #B45309; font-family: inherit; font-weight: 600; }
/* The drop zone's Browse is a <label> around the file input, so it cannot be
 * a Button; it is drawn as the same Me Up button by hand. */
#fpig-root .fpig-btn {
	display: inline-flex; align-items: center; height: 29px; padding: 0 11px; border-radius: 3px; box-sizing: border-box;
	background: #fff; border: 1px solid #525e64; color: #525e64;
	box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1), 0 1px 2px rgba(0, 0, 0, 0.18);
	letter-spacing: 0; font-weight: 600; font-size: 12px; line-height: 1; cursor: pointer; text-decoration: none;
	transition: background-color .12s ease, color .12s ease, border-color .12s ease, box-shadow .12s ease;
}
#fpig-root .fpig-drop-actions { display: inline-flex; gap: 8px; flex-wrap: wrap; justify-content: center; }
#fpig-root button.fpig-btn { font-family: inherit; margin: 0; }
#fpig-root button.fpig-btn:focus-visible { outline: 2px solid #2271b1; outline-offset: 2px; }
#fpig-root .fpig-btn:hover, #fpig-root .fpig-btn:has(:focus-visible) { background: #525e64; color: #fff; border-color: #525e64; box-shadow: 0 3px 6px rgba(0, 0, 0, 0.16), 0 3px 6px rgba(0, 0, 0, 0.22); }
#fpig-root .fpig-options { display: flex; flex-direction: column; gap: 6px; color: #1e1e1e; margin: 0 0 18px; font-size: 13px; }
#fpig-root fieldset.fpig-lockable { border: none; margin: 0; padding: 0; min-width: 0; }
#fpig-root .fpig-locked { opacity: .55; pointer-events: none; }
#fpig-root .fpig-options .fpig-options-row { display: flex; gap: 24px; flex-wrap: wrap; align-items: center; min-height: 32px; }
#fpig-root .fpig-options .fpig-options-row.is-hidden { visibility: hidden; }
#fpig-root .fpig-opt-group { display: inline-flex; align-items: center; gap: 10px; }
#fpig-root .fpig-options .fpig-opt-label { color: var(--sub); font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .05em; white-space: nowrap; }
#fpig-root .fpig-options .fpig-opt-warn { color: #B45309; font-weight: 600; }
#fpig-root .fpig-options .fpig-opt-hint { color: var(--sub); font-size: 12px; white-space: nowrap; }
#fpig-root .fpig-options .fpig-opt-hint--wrap { white-space: normal; max-width: 560px; line-height: 1.4; }
#fpig-root .fpig-options .fpig-opt-nowrap { white-space: nowrap; }
/* The folder group is a two-column grid: label and dropdown on the first row, centred on each other; the chosen subfolder's path on a second row under the dropdown only. */
#fpig-root .fpig-opt-group.fpig-opt-group--folder { display: inline-grid; grid-template-columns: auto auto; column-gap: 10px; row-gap: 2px; align-items: center; }
#fpig-root .fpig-opt-group--folder .fpig-folder-pick { display: contents; }
#fpig-root .fpig-options .fpig-folder-path { grid-column: 2; padding-left: 2px; }
#fpig-root .fpig-options .components-toggle-control .components-base-control__field { margin-bottom: 0; }
#fpig-root .fpig-options .components-toggle-control { margin: 0; }
#fpig-root .fpig-options .fpig-opt-date { height: 32px; min-height: 32px; padding: 0 8px; font-size: 13px; border: 1px solid #949494; border-radius: 2px; background: #fff; color: #1e1e1e; box-shadow: none; }
#fpig-root .fpig-options .fpig-opt-date:focus { border-color: var(--wp-admin-theme-color, #3858e9); box-shadow: 0 0 0 .5px var(--wp-admin-theme-color, #3858e9); outline: none; }
#fpig-root .fpig-options .fpig-opt-date.is-hidden { visibility: hidden; }
#fpig-root .fpig-mode-group.is-disabled { opacity: .6; pointer-events: none; }
#fpig-root .fpig-mode-group .components-base-control__field { margin-bottom: 0; }
#fpig-root .fpig-mode-radios label { margin-right: 12px; }
/* Run summary: the library's Notice (success / warning edge, dismiss), with
 * the desktop's savings figures as a stat row inside it. */
#fpig-root .fpig-console { margin: 0 0 18px; }
/* The desktop app's Upload Complete popup: slate panel, white text, the title in a dark pill, an info mark on the left */
#fpig-root .fpig-console--meup { position: relative; background: #4d6b8c; color: #fff; border-radius: 6px; padding: 12px 40px 14px 58px; box-shadow: 0 2px 8px rgba(0,0,0,.22); }
#fpig-root .fpig-console-info { position: absolute; left: 18px; top: 50%; transform: translateY(-50%); width: 22px; height: 22px; border-radius: 50%; background: #fff; color: #4d6b8c; font: italic 700 14px/22px Georgia, "Times New Roman", serif; text-align: center; }
#fpig-root .fpig-console-body { max-width: 640px; margin: 0 auto; }
#fpig-root .fpig-console-title { text-align: center; margin: 0 0 8px; }
#fpig-root .fpig-console-pill { display: inline-block; background: #233648; color: #fff; font-size: 13px; font-weight: 700; padding: 3px 12px; border-radius: 10px; }
#fpig-root .fpig-console--meup.is-network .fpig-console-pill { background: #d63638; }
#fpig-root .fpig-console-settling { font-weight: 600; color: #fff; }
#fpig-root .fpig-console-sub { margin: 0 0 6px; color: #fff; font-size: 13px; line-height: 1.5; }
#fpig-root .fpig-console-lead { text-align: center; margin-bottom: 10px; }
#fpig-root .fpig-console-sub b { font-family: var(--mono); font-weight: 600; }
#fpig-root .fpig-console-stop { color: #ffd166; font-weight: 600; text-align: center; }
#fpig-root .fpig-console-amber { color: #ffd166; font-weight: 600; }
#fpig-root .fpig-console-head { font-size: 13px; font-weight: 700; text-decoration: underline; margin: 0 0 4px; }
#fpig-root .fpig-console-note { font-size: 12px; color: rgba(255,255,255,.85); margin: 6px 0 0; }
#fpig-root .fpig-console--meup a { color: #fff; }
#fpig-root .fpig-console--meup .fpig-linkbtn { color: #fff; }
#fpig-root .fpig-linkcheck { max-width: 560px; }
#fpig-root .fpig-linkcheck-line { font-size: 12px; margin: 4px 0 0; color: #1e1e1e; white-space: normal; line-height: 1.5; }
#fpig-root .fpig-linkcheck-line.is-verdict { font-weight: 600; }
/* A split button: the action on the left, a joined "?" segment on the right that opens the explanation. */
#fpig-root .fpig-splitbtn { position: relative; display: inline-flex; align-items: stretch; }
#fpig-root .fpig-splitbtn .fpig-linkcheck-btn.components-button { border-top-right-radius: 0; border-bottom-right-radius: 0; }
#fpig-root .fpig-splitbtn .fpig-linkcheck-why.components-button { border-top-left-radius: 0; border-bottom-left-radius: 0; margin-left: -1px; min-width: 0; padding: 0 10px; font-weight: 700; background: rgba(82, 94, 100, 0.1); }
#fpig-root .fpig-splitbtn .fpig-linkcheck-why.components-button { color: #525e64; }
#fpig-root .fpig-splitbtn .fpig-linkcheck-why.components-button:hover,
#fpig-root .fpig-splitbtn .fpig-linkcheck-why.components-button:focus,
#fpig-root .fpig-splitbtn .fpig-linkcheck-why.components-button:active { background: #525e64; border-color: #525e64; color: #fff; }
#fpig-root .fpig-splitbtn .fpig-linkcheck-why.components-button[aria-expanded="true"] { background: #525e64; border-color: #525e64; color: #fff; }
.fpig-linkcheck-modal.components-modal__frame { max-width: 600px; }
.fpig-linkcheck-modal .fpig-linkcheck-modal-text { margin: 0; font-size: 13px; line-height: 1.6; color: #1e1e1e; }
.fpig-linkcheck-modal .fpig-linkcheck-modal-text h4 { margin: 14px 0 2px; font-size: 13px; font-weight: 700; color: #1e1e1e; }
.fpig-linkcheck-modal .fpig-linkcheck-modal-text h4:first-child { margin-top: 0; }
.fpig-engine-modal .fpig-linkcheck-modal-text { margin: 0; font-size: 13px; line-height: 1.6; color: #1e1e1e; }
.fpig-engine-modal .fpig-linkcheck-modal-text p { margin: 0 0 10px; }
.fpig-engine-notice { margin: 12px 0; padding: 12px 16px; border-left: 4px solid #f0b429; background: #fff8e5; }
#fpig-root .fpig-hint.fpig-engine-off, #fpig-root .fpig-optblock .fpig-hint.fpig-engine-off { color: #b45309; }
.fpig-linkcheck-modal .fpig-linkcheck-modal-text p { margin: 0; color: #3c434a; }
.fpig-linkcheck-modal .components-modal__header .components-button { width: 36px; height: 36px; min-width: 36px; padding: 0; }
.fpig-linkcheck-modal .components-modal__header .components-button svg { width: 20px; height: 20px; }
#fpig-root .fpig-linkcheck-help { position: absolute; top: calc(100% + 8px); left: 0; z-index: 20; width: min(460px, 80vw); padding: 12px 14px; background: #fff; border: 1px solid #c3c4c7; border-radius: 4px; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.14); color: #1e1e1e; font-size: 12px; font-weight: 400; line-height: 1.5; white-space: normal; text-align: left; }

#fpig-root .fpig-sizes-fmt { text-align: center; }
#fpig-root .fpig-sizes th.fpig-sizes-col { vertical-align: bottom; }
#fpig-root .fpig-sizes-fmt.is-off { color: #999; }
#fpig-root .fpig-linkbtn { background: none; border: 0; padding: 0; color: #2271b1; text-decoration: underline; cursor: pointer; font: inherit; }
#fpig-root .fpig-console-x { position: absolute; top: 6px; right: 8px; border: none; background: none; cursor: pointer; font-size: 18px; color: rgba(255,255,255,.8); }
#fpig-root .fpig-console-x:hover { color: #fff; }
#fpig-root .fpig-stats { margin: 0; }
#fpig-root .fpig-stats-row { display: flex; gap: 4px 22px; flex-wrap: wrap; margin: 0 0 3px; }
#fpig-root .fpig-stat { font-size: 13px; color: #fff; white-space: nowrap; }
#fpig-root .fpig-stat span { font-size: 13px; }
#fpig-root .fpig-stat span::after { content: ": "; }
#fpig-root .fpig-stat b { font: 700 13px/1.4 var(--mono); color: #9be26c; font-variant-numeric: tabular-nums; }
#fpig-root .fpig-stat.is-na b { color: rgba(255,255,255,.75); font-weight: 600; }
/* A companion that came out larger than its source, kept because discarding is off: the saving is negative, and amber says so */
#fpig-root .fpig-stat.is-neg b { color: #ffc966; }
#fpig-root .fpig-discards { margin: 6px 0 0; color: rgba(255,255,255,.85); font-size: 12px; }
/* Results list: the same compact table vocabulary as the Sizes panel. */
#fpig-root .fpig-results { background: #fff; border: 1px solid #ddd; border-radius: 8px; overflow: hidden; margin: 22px 0; }
#fpig-root .fpig-results table { border: none; width: 100%; table-layout: fixed; border-collapse: collapse; font-size: 13px; }
#fpig-root .fpig-results th {
	text-align: left; font-weight: 600; font-size: 11px; text-transform: uppercase;
	letter-spacing: .05em; color: var(--sub); background: #f6f7f7; padding: 8px 12px; border-bottom: 1px solid #ddd;
}
#fpig-root .fpig-results td {
	padding: 6px 12px; border-bottom: 1px solid #f0f0f0; color: #1e1e1e;
	white-space: nowrap; overflow: hidden; text-overflow: ellipsis; vertical-align: middle;
}
#fpig-root .fpig-results tr:last-child td { border-bottom: none; }
#fpig-root .fpig-results td.fpig-cell-file { font-family: var(--mono); font-size: 12px; }
#fpig-root .fpig-results td.fpig-cell-file a { text-decoration: none; }
#fpig-root .fpig-results td.fpig-cell-file a:hover { text-decoration: underline; }
#fpig-root .fpig-name { display: inline-flex; max-width: calc(100% - 50px); vertical-align: middle; }
#fpig-root .fpig-name-head { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#fpig-root .fpig-name-tail { flex: none; white-space: nowrap; }
#fpig-root .fpig-results td.fpig-cell-detail { color: #1e1e1e; line-height: 1.6; }
#fpig-root .fpig-results td.fpig-cell-detail div { overflow: hidden; text-overflow: ellipsis; }
#fpig-root .fpig-row-icon {
	display: inline-block; width: 36px; height: 36px; line-height: 36px; font-size: 20px; text-align: center;
	color: #757575; vertical-align: middle; margin-right: 10px;
}
#fpig-root .fpig-row-thumb {
	width: 36px; height: 36px; object-fit: cover; border-radius: 4px;
	vertical-align: middle; margin-right: 10px; background: #f0f0f0;
}
#fpig-root .fpig-pill {
	display: inline-block; font-size: 11px; font-weight: 500; line-height: 1;
	padding: 4px 8px; border-radius: 2px; background: #f0f0f0; color: #1e1e1e;
}
#fpig-root .fpig-pill--done, #fpig-root .fpig-pill--overwritten { background: #edfaef; color: #1a7a33; }
#fpig-root .fpig-pill--error { background: #fce8e6; color: #b32d2e; }
#fpig-root .fpig-pill--working, #fpig-root .fpig-pill--uploading, #fpig-root .fpig-pill--batched { background: #e8ecfd; color: #2c3fbf; }
#fpig-root .fpig-pill--held, #fpig-root .fpig-pill--stopped, #fpig-root .fpig-pill--queued { background: #f0f0f0; color: #757575; }
#fpig-root .fpig-pill--retrying { background: #fcf9e8; color: #8a5a00; }
#fpig-root .fpig-row-remove.components-button { float: right; color: #757575; min-width: 0; padding: 0 6px; height: 24px; font-size: 16px; line-height: 1; }
#fpig-root .fpig-row-remove.components-button:hover { color: #cc1818; }
#fpig-root .fpig-list-more { padding: 8px 12px; color: var(--sub); font-size: 12px; text-align: center; }
#fpig-root .fpig-list-tools { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border-bottom: 1px solid #ddd; background: #fff; }
#fpig-root .fpig-list-clear { margin-left: auto; color: #C4402F; font-size: 12px; }
#fpig-root .fpig-wm-make { margin-left: 8px; }
#fpig-root .fpig-wm-maker { margin: 6px 0 10px; padding: 10px 12px; border: 1px solid #ddd; border-radius: 4px; background: #fafafa; display: flex; flex-direction: column; gap: 10px; }
#fpig-root .fpig-wm-maker-text, #fpig-root .fpig-wm-maker-text2 { width: 320px; max-width: 100%; }
#fpig-root .fpig-wm-maker .fpig-adv-row { grid-template-columns: 176px minmax(0, max-content) minmax(0, 1fr); }
#fpig-root .fpig-wm-maker .fpig-adv-controls { flex-wrap: wrap; row-gap: 6px; }
#fpig-root .fpig-wm-maker input[type="text"] { min-height: 32px; font-size: 13px; padding: 0 8px; }
#fpig-root .fpig-wm-maker select { width: 180px; max-width: 100%; min-height: 32px; font-size: 13px; line-height: 30px; padding: 0 24px 0 8px; }
#fpig-root .fpig-wm-maker-color, #fpig-root .fpig-wm-maker-color2 { width: 48px; height: 28px; padding: 0 2px; vertical-align: middle; margin-right: 12px; }
#fpig-root .fpig-wm-maker-color, #fpig-root .fpig-wm-maker-color2 { margin-left: 8px; margin-right: 0; }
#fpig-root .fpig-wm-maker-size { width: 140px; margin-left: 12px; vertical-align: middle; }
#fpig-root .fpig-wm-maker-actions { display: flex; gap: 8px; margin-top: 4px; }
#fpig-root .fpig-list-search { width: 280px; }
#fpig-root .fpig-list-search .components-base-control__field { margin-bottom: 0; }
#fpig-root .fpig-list-status { min-width: 150px; }
#fpig-root .fpig-list-count { margin-left: auto; color: var(--sub); font-size: 12px; }
#fpig-root .fpig-list-empty { height: 49px; padding: 0 12px; color: var(--sub); font-size: 12px; }
#fpig-root .fpig-eyebrow {
	font-family: var(--display); font-weight: 700; font-size: 11px; text-transform: uppercase;
	letter-spacing: .1em; color: var(--steel); margin: 26px 0 10px;
}
#fpig-root .fpig-dragwrap { position: relative; margin-bottom: 8px; }
#fpig-root .fpig-dragwrap.is-dragging .fpig-panel { border-color: var(--accent); box-shadow: 0 2px 10px rgba(31,85,115,.18); }
#fpig-root .fpig-draghandle {
	position: absolute; top: 13px; right: 12px; z-index: 1; cursor: grab;
	color: #949494; font-size: 14px; line-height: 1; padding: 4px 6px; user-select: none;
}
#fpig-root .fpig-draghandle:hover { color: #1e1e1e; }
#fpig-root .fpig-panel { background: #fff; border: 1px solid var(--line); border-radius: 8px; padding: 0; margin-bottom: 0; }
#fpig-root .fpig-panel-head {
	display: flex; align-items: center; gap: 12px; width: 100%; margin: 0; padding: 12px 44px 12px 16px;
	background: none; border: 0; border-radius: 8px; text-align: left; cursor: pointer;
	font-family: inherit; font-size: 13px; line-height: 1.4; color: #1e1e1e;
}
#fpig-root .fpig-panel-head:hover { background: #f6f7f7; }
#fpig-root .fpig-panel-head:focus-visible { outline: 2px solid var(--wp-admin-theme-color, #3858e9); outline-offset: -2px; }
#fpig-root .fpig-panel-head.is-open { border-radius: 8px 8px 0 0; }
#fpig-root .fpig-panel-title { font-weight: 600; }
#fpig-root .fpig-panel-state { flex: 1; color: var(--sub); font-family: var(--mono); font-size: 12px; }
#fpig-root .fpig-panel-state.is-alert { color: #b32d2e; font-weight: 600; }
#fpig-root .fpig-pro-badge { display: inline-block; vertical-align: middle; margin-left: 8px; padding: 1px 7px; border-radius: 999px; background: var(--accent); color: #fff; font: 700 10px/16px var(--mono, monospace); letter-spacing: .08em; text-transform: uppercase; }
#fpig-root .fpig-panel-title .fpig-pro-badge { margin-left: 8px; }
#fpig-root .fpig-sizes-colhead .fpig-pro-badge { margin-left: 6px; }
#fpig-root .fpig-chevron { flex: none; color: #1e1e1e; transition: transform .15s ease; }
#fpig-root .fpig-chevron.is-open { transform: rotate(90deg); }
#fpig-root .fpig-panel-body { margin: 0; padding: 12px 16px 16px; border-top: 1px solid var(--line); font-size: 13px; }
#fpig-root .fpig-panel-body p { margin: 0 0 10px; }
#fpig-root .fpig-note-warn { color: #996800; margin: 0 0 10px; }
#fpig-root .fpig-note-error { color: #C4402F; margin: 8px 0 0; }
#fpig-root .fpig-panel-body .components-toggle-control { margin: 0 0 8px; }
#fpig-root .fpig-adv .components-toggle-control { margin: 0; }
#fpig-root .fpig-panel-body .components-toggle-control .components-base-control__field { margin-bottom: 0; }
#fpig-root .fpig-panel-body .components-input-control__input { font-size: 13px; }
#fpig-root .fpig-optblock-fields { margin: 2px 0 8px; }
#fpig-root .fpig-radio { border: 0; margin: 0 0 8px; padding: 0; min-width: 0; }
#fpig-root .fpig-radio .components-radio-control,
#fpig-root .fpig-radio .components-radio-control__group,
#fpig-root .fpig-radio .components-flex { display: flex; flex-flow: row wrap; gap: 4px 18px; }
#fpig-root .fpig-radio .components-radio-control__option { margin: 0; }
#fpig-root .fpig-color { flex: 0 0 auto; width: 32px; height: 32px; padding: 2px; border: 1px solid #949494; border-radius: 2px; background: #fff; }
/* The watermark is usually light, so it sits on a solid slate grey: dark
 * enough for white lettering to read, light enough not to be a black
 * block on the page, and no pattern to break up thin strokes. */
#fpig-root .fpig-wm-thumb {
	max-height: 56px; max-width: 260px; padding: 4px; border: 1px solid #ddd; border-radius: 2px;
	background: #5a6773;
}
#fpig-root .fpig-wm-grid { display: grid; grid-template-columns: repeat(3, 22px); grid-template-rows: repeat(3, 22px); gap: 3px; padding: 3px; border: 1px solid #949494; border-radius: 2px; background: #fff; }
#fpig-root .fpig-wm-cell { border: 1px solid #dcdcde; background: #f6f7f7; border-radius: 2px; padding: 0; cursor: pointer; }
#fpig-root .fpig-wm-cell:hover { border-color: #949494; }
#fpig-root .fpig-wm-cell.is-active { background: var(--wp-admin-theme-color, #3858e9); border-color: var(--wp-admin-theme-color, #3858e9); }
#fpig-root .fpig-wm-cell:disabled { cursor: default; }
/* Columns size to their content: the name column takes whatever the longest
 * registered name needs (up to the panel width, then wraps), the numeric
 * columns stay narrow. */
#fpig-root .fpig-sizes { border-collapse: collapse; table-layout: auto; width: auto; max-width: 100%; font-size: 13px; }
#fpig-root .fpig-sizes th, #fpig-root .fpig-sizes td { text-align: left; padding: 6px 12px; border-bottom: 1px solid var(--line); vertical-align: middle; white-space: nowrap; }
#fpig-root .fpig-sizes th { font-weight: 600; color: var(--sub); font-size: 11px; text-transform: uppercase; letter-spacing: .05em; }
#fpig-root .fpig-sizes th.fpig-sizes-col, #fpig-root .fpig-sizes td.fpig-sizes-col { width: 44px; padding-right: 4px; text-align: center; }
#fpig-root .fpig-sizes th.fpig-sizes-col .components-base-control, #fpig-root .fpig-sizes td.fpig-sizes-col .components-base-control { display: inline-block; }
#fpig-root .fpig-sizes-colhead { display: block; margin-top: 2px; }
#fpig-root .fpig-sizes td.fpig-sizes-name { min-width: 160px; max-width: 520px; white-space: normal; overflow-wrap: anywhere; font-family: var(--mono); font-size: 12px; }
#fpig-root .fpig-sizes-name { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
#fpig-root .fpig-sizes-name .dashicons { font-size: 14px; width: 14px; height: 14px; color: var(--sub); }
#fpig-root .fpig-sizes .components-checkbox-control__input-container { margin: 0; }
#fpig-root .fpig-license-form { margin: 0 0 10px; }
#fpig-root .fpig-license-fields { display: flex; gap: 16px; flex-wrap: wrap; margin: 0 0 10px; }
#fpig-root .fpig-license-fields .components-base-control { width: 320px; max-width: 100%; }
#fpig-root .fpig-license-summary { margin: 0 0 12px; }
#fpig-root .fpig-license-grounded { display: block; width: 200px; max-width: 100%; height: auto; margin: 2px 0 8px; }
#fpig-root .fpig-update-line { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin: 0 0 12px; }
#fpig-root .fpig-adv { display: flex; flex-direction: column; gap: 10px; font-size: 13px; }
#fpig-root .fpig-adv-row { display: grid; grid-template-columns: 176px auto minmax(0, 1fr); gap: 0 14px; align-items: center; }
#fpig-root .fpig-adv-label { font-weight: 500; color: #1e1e1e; }
#fpig-root .fpig-adv-controls { display: flex; align-items: center; gap: 10px; white-space: nowrap; }
#fpig-root .fpig-adv-controls .fpig-adv-help { white-space: normal; }
#fpig-root .fpig-adv-field { display: inline-flex; align-items: center; gap: 6px; }
#fpig-root .fpig-adv-unit { color: #1e1e1e; }
#fpig-root .fpig-adv-help { color: var(--sub); font-size: 12px; line-height: 1.4; }
#fpig-root .fpig-adv-logs { display: flex; gap: 24px; align-items: flex-end; flex-wrap: wrap; margin-bottom: 12px; }
#fpig-root .fpig-adv-buttons { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
#fpig-root .fpig-delivery { color: #1e1e1e; font-size: 13px; line-height: 1.5; }
#fpig-root .fpig-delivery p { margin: 0 0 10px; }
#fpig-root .fpig-delivery .fpig-subhead { margin: 14px 0 6px; }
#fpig-root .fpig-delivery-ok { color: #135e2b; font-weight: 600; }
#fpig-root .fpig-delivery-code { background: #f6f7f7; border: 1px solid #dcdcde; border-radius: 4px; padding: 10px 12px; font: 12px/1.5 var(--mono); white-space: pre; overflow-x: auto; margin: 0 0 12px; }
#fpig-root .fpig-adv .components-toggle-control .components-base-control__field { margin-bottom: 0; }
#fpig-root .fpig-adv .components-input-control__input { font-size: 13px; }
#fpig-root .fpig-cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 14px; align-items: start; }
#fpig-root .fpig-optblock { background: var(--mist); border-radius: 6px; padding: 12px 14px; min-width: 0; }
#fpig-root .fpig-optblock-fields { flex-wrap: wrap; row-gap: 8px; }
#fpig-root .fpig-optblock select { max-width: 100%; min-height: 32px; font-size: 13px; line-height: 30px; padding: 0 24px 0 8px; }
#fpig-root .fpig-optblock p { margin: 0 0 8px; }
#fpig-root .fpig-optblock p:last-child { margin-bottom: 0; }
#fpig-root .fpig-optblock .fpig-hint { color: #646970; font-size: 12px; }
#fpig-root .fpig-subhead {
	font-family: var(--display); font-weight: 700; font-size: 11px; text-transform: uppercase;
	letter-spacing: .07em; color: var(--steel); margin: 0 0 8px;
}
@media (prefers-reduced-motion: reduce) { #fpig-root * { transition: none !important; } }
`;
	const fpigStyleEl = document.createElement( 'style' );
	fpigStyleEl.textContent = FPIG_CSS + ( settings.dsegFontUrl
		? `@font-face { font-family: 'DSEG7 Classic Mini'; font-style: normal; font-weight: 700; font-display: swap; src: url(${ JSON.stringify( settings.dsegFontUrl ) }) format('woff2'); }`
		: '' ) + ( settings.fredokaFontUrl
		? `@font-face { font-family: 'Fredoka'; font-style: normal; font-weight: 600; font-display: swap; src: url(${ JSON.stringify( settings.fredokaFontUrl ) }) format('woff2'); }`
		: '' );
	document.head.appendChild( fpigStyleEl );

	/* ------------------------------------------------------------------ *
	 * Vips adapter.
	 *
	 * Primary: the plugin's bundled wasm-vips worker (raw libvips API —
	 * watermark, background flatten, progressive, per-format effort).
	 * Fallback: core's @wordpress/vips wrapper module, if the bundled
	 * worker fails to boot for any reason.
	 * ------------------------------------------------------------------ */

	/*
	 * Worker POOL: vips calls block their worker thread, so one worker means
	 * one image at a time no matter how many files process "concurrently".
	 * Several workers (each with a couple of libvips threads) parallelize
	 * per-file work the way the desktop app's sharp engine pool does.
	 */
	// A 2-core machine gets a single worker: each worker already runs two
	// libvips threads, so a second one adds no throughput there and only
	// doubles the wasm heap the browser may reclaim by killing a worker.
	// Auto caps at 4: every worker holds a wasm heap that grows to 1GB and
	// never shrinks (6 workers took the tab past 3GB on large photos, 8GB
	// on the user's 1116-entry run). The Advanced "Image workers" setting
	// can raise it to 6 or lower it further.
	const VIPS_POOL_AUTO_MAX = 4;
	function vipsPoolSizeFor( cores ) {
		return cores <= 2 ? 1 : Math.min( VIPS_POOL_AUTO_MAX, Math.max( 2, cores - 4 ) );
	}
	// Privacy extensions spoof navigator.hardwareConcurrency on the page
	// (seen: 2 reported on a 10-core Mac, which pinned the pool at 2). A
	// worker's own reading is usually left alone, so take the larger.
	let vipsCores = navigator.hardwareConcurrency || 4;
	// Each worker crash shrinks the cap: under memory pressure (each wasm
	// instance holds a multi-hundred-MB heap) a smaller pool survives where
	// a full one gets its workers OOM-killed.
	/* Pool size before any crash shrinks it: the Advanced "Image workers"
	 * setting when set (it may exceed the auto size — the desktop app runs
	 * more encoders than the auto formula gives), else the core-count rule.
	 * Read at run start and after the core probe, once settings are loaded. */
	function poolBase() {
		return imageWorkersCap() || vipsPoolSizeFor( vipsCores );
	}
	let vipsPoolCap = vipsPoolSizeFor( vipsCores );
	try {
		const probe = new Worker( URL.createObjectURL( new Blob( [ 'postMessage( navigator.hardwareConcurrency || 0 )' ], { type: 'text/javascript' } ) ) );
		probe.onmessage = ( { data } ) => {
			probe.terminate();
			if ( data > vipsCores ) {
				fpigLog( 2, `cores: page reports ${ vipsCores }, worker reports ${ data }; pool sized for ${ data }` );
				vipsCores = data;
				vipsPoolCap = Math.max( vipsPoolCap, poolBase() );
			}
		};
		probe.onerror = () => probe.terminate();
	} catch ( e ) {
		// No blob workers here; the page's figure stands.
	}
	const vipsPool = [];
	let vipsWorkerBroken = false;
	let vipsWorkerBrokenReason = '';
	/* The engine could not START in a worker at all (on iPadOS/iOS WebKit the
	 * build's fixed 1GB wasm heap is refused: "could not allocate memory").
	 * That is a fact about this device, not a run, so it holds for the page:
	 * every file from then on uploads as-is and WordPress makes the sizes on
	 * the server, the way Browser processing off does, and the header says so. */
	let vipsEngineDown = false;
	let vipsEngineDownReason = '';
	// 'boot': the engine said why it cannot start (the heap refused: iPadOS)
	// — final for the page. 'transient': a worker died or never answered
	// with no cause given (a blocked or slow first fetch of the scripts,
	// seen in Brave) — the next Start gets one more probe.
	let vipsEngineDownKind = '';
	let vipsEverAnswered = false; // some worker on this page has answered a call: the engine CAN run here
	function markEngineDown( reason, kind = 'transient' ) {
		if ( vipsEngineDown ) {
			return;
		}
		vipsEngineDown = true;
		vipsEngineDownKind = kind;
		vipsEngineDownReason = reason;
		vipsWorkerBroken = true;
		vipsWorkerBrokenReason = reason;
		if ( runStats ) {
			runStats.serverSizes = true;
			runStats.engineDown = true;
		}
		fpigLog( 1, `image engine could not start on this device (${ reason }); originals upload as they are and the server makes the sizes` );
		// eslint-disable-next-line no-console
		console.error( '[CSU] image engine could not start on this device:', reason );
		window.dispatchEvent( new Event( 'fpig-engine' ) );
	}
	// Calls that crashed a worker twice (original + retry) this run. One is
	// a per-file problem (an image too large for the worker heap); a second
	// one on a different call means the environment itself is the problem.
	let vipsDoubleCrashes = 0;
	let rpcId = 0;

	/* "Broken" is a per-run verdict, not a page-lifetime one: the crash that
	 * earned it (typically an OOM kill under memory pressure) may be long
	 * gone by the next run, and a stale flag would silently skip optimize,
	 * watermark and companions for every file after it. */
	/* The second chance: forget a transient engine-down verdict so Start can
	 * probe again. The header and the options follow through the event. */
	function forgetEngineDown() {
		if ( ! vipsEngineDown || 'transient' !== vipsEngineDownKind ) {
			return false;
		}
		vipsEngineDown = false;
		vipsEngineDownKind = '';
		vipsEngineDownReason = '';
		vipsWorkerBroken = false;
		vipsWorkerBrokenReason = '';
		if ( runStats ) {
			runStats.serverSizes = false;
			runStats.engineDown = false;
		}
		fpigLog( 2, 'image engine: probing again on Start (the earlier failure gave no cause)' );
		window.dispatchEvent( new Event( 'fpig-engine' ) );
		return true;
	}
	function resetVipsPoolHealth() {
		if ( vipsEngineDown ) {
			return; // the engine cannot start here; that does not change between runs
		}
		if ( vipsWorkerBroken ) {
			fpigLog( 2, `image workers re-enabled for the new run (were disabled: ${ vipsWorkerBrokenReason })` );
		}
		vipsWorkerBroken = false;
		vipsWorkerBrokenReason = '';
		vipsDoubleCrashes = 0;
		vipsPoolCap = poolBase();
	}

	/* The engine's files — the worker script, the wasm-vips module and its
	 * two wasm binaries — are fetched once per page, and every worker starts
	 * from blobs of them. No fetch at spawn time: a worker spawned during a
	 * network blip used to die on its script fetch and fail the file it was
	 * for, and a host that marks scripts no-store made every spawn refetch
	 * them. No header or MIME requirement on the files: WebKit checks COEP
	 * on a worker's imports and Chrome on a worker script fetched from the
	 * server, a blob has no headers to check, and a wasm blob carries its
	 * own type so the streaming compile works on any host. And the libvips
	 * thread workers import the module blob instead of refetching the 80 KB
	 * module ten times per worker. window.fpigVipsHeap (diagnostics and the
	 * e2e suite) overrides the heap the engine asks for; the build needs its
	 * full 1GB, so a smaller figure makes the boot fail — the way iPadOS
	 * does — for testing. */
	let engineFilesPromise = null;
	/* The download in flight: its abort handle and the files still out.
	 * A download that neither finishes nor fails (crowsnest, 6 Oct 2026:
	 * no error, no worker, only the probe's timeout) is aborted by the
	 * probe, which names the files still out; the abort rejects the
	 * promise, so the second chance on the next Start fetches afresh
	 * instead of waiting on the same stuck request. */
	let engineFilesFetch = null;
	function abortEngineFiles() {
		if ( ! engineFilesFetch || ! engineFilesFetch.pending.size ) {
			return '';
		}
		const stuck = [ ...engineFilesFetch.pending ].join( ', ' );
		engineFilesFetch.controller.abort();
		return stuck;
	}
	let vipsWorkerBlobUrl = null;
	function ensureEngineFiles() {
		if ( ! engineFilesPromise ) {
			engineFilesPromise = ( async () => {
				const controller = new AbortController();
				engineFilesFetch = { controller, pending: new Set() };
				const { pending } = engineFilesFetch;
				const fetchBlobUrl = async ( url, type ) => {
					const name = String( url ).split( '?' )[ 0 ].split( '/' ).pop();
					pending.add( name );
					const response = await fetch( url, { credentials: 'same-origin', signal: controller.signal } );
					if ( ! response.ok ) {
						throw new Error( sprintf( __( '%1$s: HTTP %2$d' ), name, response.status ) );
					}
					const body = 'text/javascript' === type ? await response.text() : await response.arrayBuffer();
					pending.delete( name );
					return { url: URL.createObjectURL( new Blob( [ body ], { type } ) ), body };
				};
				fpigLog( 2, 'image engine: fetching the engine files' );
				const files = settings.vipsFiles || {};
				const [ moduleBlob, workerBlob, ...wasmBlobs ] = await Promise.all( [
					fetchBlobUrl( settings.vipsModuleUrl, 'text/javascript' ),
					fetchBlobUrl( settings.vipsWorkerUrl, 'text/javascript' ),
					...Object.keys( files ).map( ( name ) => fetchBlobUrl( files[ name ], 'application/wasm' ) ),
				] );
				const fileUrls = {};
				Object.keys( files ).forEach( ( name, i ) => {
					fileUrls[ name ] = wasmBlobs[ i ].url;
				} );
				const heap = parseInt( window.fpigVipsHeap, 10 ) || 0;
				vipsWorkerBlobUrl = URL.createObjectURL( new Blob( [
					'self.fpigVipsModuleUrl = ' + JSON.stringify( moduleBlob.url ) + ';',
					' self.fpigVipsBaseUrl = ' + JSON.stringify( settings.vipsBaseUrl || '' ) + ';',
					' self.fpigVipsFiles = ' + JSON.stringify( fileUrls ) + ';',
					heap > 0 ? ' self.fpigVipsHeap = ' + heap + ';' : '',
					'\n',
					workerBlob.body,
				], { type: 'text/javascript' } ) );
				engineFilesFetch = null;
				fpigLog( 2, 'image engine: engine files fetched' );
			} )().catch( ( error ) => {
				engineFilesPromise = null; // a later Start (the second chance) fetches again
				const aborted = engineFilesFetch && engineFilesFetch.controller.signal.aborted;
				engineFilesFetch = null;
				if ( ! aborted ) { // an abort came from the probe, which has said why
					markEngineDown( sprintf( __( 'the engine files could not be fetched (%s)' ), ( error && error.message ) || error ) );
				}
				const down = new Error( sprintf( __( 'Image engine could not start on this device: %s' ), vipsEngineDownReason ) );
				down.fpigWorkerCrash = true;
				down.fpigEngineDown = true;
				throw down;
			} );
		}
		return engineFilesPromise;
	}
	function vipsWorkerScriptUrl() {
		return vipsWorkerBlobUrl;
	}

	/* The cap that applies right now: the run's base (setting or auto),
	 * shrunk by any worker crashes since the run started. */
	function poolLimit() {
		return vipsPoolCap;
	}

	function makePoolWorker() {
		const slot = { worker: null, pending: new Map(), ops: 0, answered: 0 };
		slot.worker = new Worker( vipsWorkerScriptUrl(), { type: 'module' } );
		slot.worker.onmessage = ( { data } ) => {
			slot.answered++;
			vipsEverAnswered = true;
			const pendingCall = slot.pending.get( data.id );
			if ( ! pendingCall ) {
				return;
			}
			slot.pending.delete( data.id );
			if ( data.error && data.boot ) {
				// The engine failed to boot inside the worker. Retire the slot and
				// fail every call on it with an engine-down error: vipsRpc does not
				// retry those, and processFile re-runs the file the server way.
				markEngineDown( data.error, 'boot' );
				slot.worker.terminate();
				const index = vipsPool.indexOf( slot );
				if ( -1 !== index ) {
					vipsPool.splice( index, 1 );
				}
				const down = () => {
					const error = new Error( sprintf( __( 'Image engine could not start on this device: %s' ), data.error ) );
					error.fpigWorkerCrash = true;
					error.fpigEngineDown = true;
					return error;
				};
				pendingCall.reject( down() );
				for ( const call of slot.pending.values() ) {
					call.reject( down() );
				}
				slot.pending.clear();
			} else if ( data.error ) {
				pendingCall.reject( new Error( data.error ) );
			} else {
				pendingCall.resolve( data.result );
			}
		};
		slot.worker.onerror = ( event ) => {
			// Uncaught worker crash: module/wasm boot failure or a wasm abort
			// (typically OOM). Retire the slot and let vipsRpc retry the lost
			// calls once on a smaller pool.
			// A bare Event (no message) means the browser killed the worker
			// without any exception reaching JS: on a worker that already
			// answered calls that is a memory-pressure termination; on one
			// that never answered, the module or wasm failed to start (a
			// missing file, a blocked fetch, or a policy header mismatch).
			const detail = event && event.message
				? event.message + ( event.filename ? ' (' + event.filename + ':' + event.lineno + ')' : '' )
				: ( slot.answered > 0
					? __( 'terminated by the browser with no error details (usually memory pressure)' )
					: __( 'failed to start (no error details)' ) );
			// eslint-disable-next-line no-console
			console.error( '[CSU] vips worker crashed:', detail || event, `after ${ slot.answered } answer(s), ${ slot.ops } call(s)` );
			slot.worker.terminate();
			const index = vipsPool.indexOf( slot );
			if ( -1 !== index ) {
				vipsPool.splice( index, 1 );
			}
			vipsPoolCap = Math.max( 1, vipsPoolCap - 1 );
			// In the client log too: a run that slowed because the browser
			// killed workers under memory pressure used to explain itself
			// only in the console, which a copied log never carried.
			fpigLog( 1, `image worker crashed: ${ detail } (after ${ slot.answered } answer(s), ${ slot.ops } call(s)); ${ vipsPool.length } worker(s) left, pool capped at ${ vipsPoolCap } for this run` );
			// Died before its first answer, and no worker on this page has ever
			// answered: the engine cannot run here at all (iPadOS kills the
			// worker outright on the 1GB heap, with no message; a blocked or
			// mis-served module does the same). Not a per-run crash — switch
			// this device to server-side sizes. A worker that dies before
			// answering AFTER others have worked is memory pressure: the usual
			// shrink-and-retry applies.
			const engineDown = 0 === slot.answered && ! vipsEverAnswered;
			if ( engineDown ) {
				markEngineDown( detail );
			}
			const message = engineDown
				? sprintf( __( 'Image engine could not start on this device: %s' ), detail )
				: sprintf( __( 'Image worker crashed: %s' ), detail );
			for ( const call of slot.pending.values() ) {
				const error = new Error( message );
				error.fpigWorkerCrash = true;
				if ( engineDown ) {
					error.fpigEngineDown = true;
				}
				call.reject( error );
			}
			slot.pending.clear();
		};
		return slot;
	}

	let lastSpawnAt = 0;

	/* Workers keep their wasm heaps (sized by the largest image they handled,
	 * never shrinking) for as long as they live, and Chrome counts them
	 * against the page's renderer process. Drain the pool once a run has
	 * been idle for a bit; the next run regrows it on demand. */
	const POOL_DRAIN_AFTER_MS = 15000;
	let poolDrainTimer = null;
	function drainIdlePool() {
		for ( let i = vipsPool.length - 1; i >= 0; i-- ) {
			if ( 0 === vipsPool[ i ].pending.size ) {
				vipsPool[ i ].worker.terminate();
				vipsPool.splice( i, 1 );
			}
		}
		fpigLog( 2, `vips pool drained after idle (${ vipsPool.length } busy worker(s) kept)` );
	}
	function schedulePoolDrain() {
		cancelPoolDrain();
		poolDrainTimer = setTimeout( () => {
			poolDrainTimer = null;
			drainIdlePool();
		}, POOL_DRAIN_AFTER_MS );
	}
	function cancelPoolDrain() {
		if ( poolDrainTimer ) {
			clearTimeout( poolDrainTimer );
			poolDrainTimer = null;
		}
	}

	// Support hook: `fpigDebug.poolSize()` / `fpigDebug.log` from the console.
	window.fpigDebug = { poolSize: () => vipsPool.length, get log() { return clientLog; }, netFailingSince: () => netMonitor.since };

	function pickPoolSlot() {
		let best = null;
		for ( const slot of vipsPool ) {
			if ( ! best || slot.pending.size < best.pending.size ) {
				best = slot;
			}
		}
		// Grow only when every existing worker is busy, and at most one spawn
		// per 750ms: each wasm instance allocates a large heap at boot, and a
		// simultaneous burst of boots is what OOM-kills workers under memory
		// pressure.
		const canSpawn = ! best || Date.now() - lastSpawnAt > 750;
		if ( ( ! best || best.pending.size > 0 ) && canSpawn && vipsPool.length < poolLimit() ) {
			lastSpawnAt = Date.now();
			fpigLog( 3, `image worker ${ vipsPool.length + 1 } of ${ poolLimit() } started` );
			const slot = makePoolWorker();
			vipsPool.push( slot );
			return slot;
		}
		// (An idle worker used to be recycled after 50 calls to cap wasm heap
		// growth. This build's heap is fixed at 1 GB and cannot grow, so the
		// recycle only paid a boot every five or six photos — a third of a
		// run's engine time on a 2,790-photo catalog.)
		return best;
	}

	function rpcOnSlot( slot, op, args ) {
		slot.ops++;
		return new Promise( ( resolve, reject ) => {
			const id = ++rpcId;
			slot.pending.set( id, { resolve, reject } );
			slot.worker.postMessage( { id, op, args } );
		} );
	}

	async function vipsRpc( op, args ) {
		await ensureEngineFiles(); // throws engine-down when they cannot be fetched
		try {
			return await rpcOnSlot( pickPoolSlot(), op, args );
		} catch ( error ) {
			if ( ! error.fpigWorkerCrash || error.fpigEngineDown ) {
				throw error; // a real image error, or an engine that cannot start here (a retry would only boot and fail again)
			}
			// The worker died out from under this call (OOM kill). Retry once
			// on the shrunken pool. Wait a beat first: one memory event tends
			// to take several workers down together, and retrying immediately
			// just lands on the next one to die.
			await new Promise( ( resolve ) => setTimeout( resolve, 1000 ) );
			try {
				return await rpcOnSlot( pickPoolSlot(), op, args );
			} catch ( retryError ) {
				if ( retryError.fpigWorkerCrash ) {
					// The same call killed a fresh worker too. The first time
					// that is the file's problem (too large for the worker
					// heap): fail just this call and keep the pool. A second
					// double crash on another call means the environment
					// can't run the bundled worker for the rest of the run.
					vipsDoubleCrashes++;
					retryError.fpigSameCallCrash = true;
					fpigLog( 1, `image worker crashed twice on the same ${ op } call: ${ retryError.message }` );
					if ( vipsDoubleCrashes >= 2 && ! vipsWorkerBroken ) {
						vipsWorkerBroken = true;
						vipsWorkerBrokenReason = retryError.message;
						fpigLog( 1, `image workers disabled for the rest of this run after repeated crashes on different calls: ${ retryError.message }` );
						// eslint-disable-next-line no-console
						console.error( '[CSU] image workers disabled for the rest of this run:', retryError.message );
					}
				}
				throw retryError;
			}
		}
	}

	let coreVipsPromise = null;
	function loadCoreVips() {
		if ( ! coreVipsPromise ) {
			coreVipsPromise = import( '@wordpress/vips/worker' );
		}
		return coreVipsPromise;
	}

	async function vipsResize( id, buffer, mimeType, resize, options ) {
		const { noCoreFallback, ...workerOptions } = options || {};
		if ( settings.vipsWorkerUrl && ! vipsWorkerBroken ) {
			try {
				// Inputs are NOT transferred — the caller reuses the original
				// buffer for every size — so structured clone copies it.
				return await vipsRpc( 'resize', { buffer, type: mimeType, resize, options: workerOptions } );
			} catch ( error ) {
				// A real image error, or a crash the caller handles itself.
				// A crash otherwise falls through to core's resizer so the
				// file still gets its sizes (slower, no watermark/companions).
				if ( ! error.fpigWorkerCrash || error.fpigEngineDown || ( noCoreFallback && ! vipsWorkerBroken ) ) {
					throw error;
				}
				fpigLog( 2, `${ id }: resizing with core vips after a worker crash` );
			}
		}
		const vips = await loadCoreVips();
		// Core's wrapper transfers its input buffer into its worker, which
		// would detach the shared decode buffer callers reuse — hand it a copy.
		return vips.vipsResizeImage( id, buffer.slice( 0 ), mimeType, resize, options );
	}

	/** Extended ops (bundled worker only). */
	function vipsConvert( buffer, inputType, outputType, options ) {
		return vipsRpc( 'convert', { buffer, inputType, outputType, options } );
	}


	/* ------------------------------------------------------------------ *
	 * Per-file pipeline.
	 * ------------------------------------------------------------------ */

	// Image types every supported browser decodes itself; a failure on one of
	// these means the file is broken, not the type unsupported.
	const BROWSER_DECODED_TYPES = new Set( [ 'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'image/bmp' ] );
	async function imageDimensions( file ) {
		const bitmap = await createImageBitmap( file );
		const dims = { width: bitmap.width, height: bitmap.height };
		bitmap.close();
		return dims;
	}

	/**
	 * Which registered sizes to generate: any size where the original exceeds
	 * the target in at least one constrained dimension (core semantics; the
	 * vips "down" fit never upscales, so equal-size results are skipped too).
	 */
	let disabledSizes = settings.disabledSizes || [];
	let formatsConfig = settings.formats || {};
	let mediaConfig = settings.media || {};

	function hexToRgb( hex ) {
		const match = /^#?([0-9a-f]{6})$/i.exec( String( hex || '' ).trim() );
		if ( ! match ) {
			return [ 255, 255, 255 ];
		}
		const n = parseInt( match[ 1 ], 16 );
		// eslint-disable-next-line no-bitwise
		return [ ( n >> 16 ) & 255, ( n >> 8 ) & 255, n & 255 ];
	}

	/**
	 * Generate WebP/AVIF companions for one placed part. Each becomes its own
	 * chunk stream; the server lays it next to its target as <file>.<fmt>.
	 * "Discard > original" drops a companion that came out no smaller than
	 * the file it accompanies. Bundled-worker only (needs vipsConvert).
	 */
	/* srcBytes is what "discard if larger" compares against (the file being
	 * uploaded); statBytes is the base of the summary's saving figure — for
	 * the original that is the raw upload, as the desktop app measures it,
	 * so the two summaries read the same way. */
	/* Whether a size gets a companion of this format. The original always
	 * does; the Sizes panel's WebP/AVIF columns can leave chosen sizes out per format. */
	function companionWanted( format, of ) {
		if ( of.startsWith( 'size:' ) ) {
			const skip = formatsConfig[ format + 'SkipSizes' ];
			return ! ( Array.isArray( skip ) && skip.includes( of.slice( 5 ) ) );
		}
		return true;
	}
	/** Encoder settings for a next-gen format, from the Media panel (always lossy). */
	function formatSaveOptions( format ) {
		return 'webp' === format
			? { quality: ( parseInt( formatsConfig.webpQuality, 10 ) || 75 ) / 100, effort: parseInt( formatsConfig.webpEffort, 10 ) || 0, lossless: false }
			: { quality: ( parseInt( formatsConfig.avifQuality, 10 ) || 60 ) / 100, effort: parseInt( formatsConfig.avifEffort, 10 ) || 0, lossless: false };
	}

	/* A size's WebP/AVIF is cut from the base pixels straight into that format
	 * (cut = { buffer, type, resize }: the base and the size's box), never
	 * re-encoded from the size's JPEG or PNG — one lossy step, not two. The
	 * original's companions are encoded from the base buffer itself. */
	function cutSize( id, cut, format, vipsOptions ) {
		return vipsResize( id, cut.buffer, cut.type, cut.resize, { ...vipsOptions, ...formatSaveOptions( format ), outputType: 'image/' + format, noCoreFallback: true } );
	}

	async function makeCompanions( buffer, mimeType, srcBytes, of, item, parts, vipsOptions, onProgress, statBytes = srcBytes, formats = [ 'webp', 'avif' ], cut = null ) {
		if ( ! settings.vipsWorkerUrl || vipsWorkerBroken ) {
			return;
		}
		const jobs = [];
		if ( formats.includes( 'webp' ) && formatsConfig.addWebp && companionWanted( 'webp', of ) ) {
			jobs.push( [ 'webp', formatsConfig.discardWebpLarger !== false ] );
		}
		if ( formats.includes( 'avif' ) && formatsConfig.addAvif && companionWanted( 'avif', of ) ) {
			jobs.push( [ 'avif', formatsConfig.discardAvifLarger !== false ] );
		}
		for ( const [ format, discardLarger ] of jobs ) {
			onProgress( sprintf( __( 'encoding %1$s for %2$s' ), format, of ) );
			let result;
			try {
				result = cut
					? await cutSize( of, cut, format, vipsOptions )
					: await vipsConvert( buffer, mimeType, 'image/' + format, { ...vipsOptions, ...formatSaveOptions( format ) } );
			} catch ( error ) {
				// Companions are an optimization — a worker crash (OOM) must
				// not fail the whole file. Skip them and keep uploading.
				if ( error.fpigWorkerCrash && ! error.fpigEngineDown ) {
					fpigLog( 1, `companion ${ format } skipped for ${ of }: ${ error.message }` );
					return;
				}
				throw error;
			}
			const statKey = format + ( of.startsWith( 'size:' ) ? 'Thumb' : '' );
			if ( discardLarger && result.buffer.byteLength >= srcBytes ) {
				if ( runStats ) {
					runStats.comp[ statKey ].discarded++;
				}
				continue;
			}
			if ( runStats ) {
				runStats.comp[ statKey ].in += statBytes;
				runStats.comp[ statKey ].out += result.buffer.byteLength;
				runStats.comp[ statKey ].count++;
			}
			const fileId = crypto.randomUUID();
			if ( 'original' === of && item.stats ) {
				item.stats[ format + 'Bytes' ] = result.buffer.byteLength;
			}
			item.companions.push( { fileId, format, of } );
			parts.push( { fileId, blob: new Blob( [ result.buffer ], { type: 'image/' + format } ) } );
		}
	}

	/* Which formats a size gets when it has no base file of its own: every
	 * size in WebP-only, and a size unticked in Base but ticked in the WebP or
	 * AVIF column. The columns decide on their own, both cut from the base
	 * pixels; a size ticked for AVIF alone is made as an AVIF file. */
	function sizeFormats( name ) {
		return {
			webp: !! formatsConfig.addWebp && ! ( formatsConfig.webpSkipSizes || [] ).includes( name ),
			avif: !! formatsConfig.addAvif && ! ( formatsConfig.avifSkipSizes || [] ).includes( name ),
		};
	}

	/* The sizes to cut. The Base column (disabledSizes) picks the sizes made
	 * as base-format files; a size unticked there but ticked for WebP or AVIF
	 * is still made, in that format alone ("alone"). In WebP-only there are no
	 * base files, so the WebP and AVIF columns decide every size and Base is
	 * moot. A size ticked in none of the columns is not made. */
	function plannedSizes( origW, origH, webpOnly = false ) {
		const planned = [];
		for ( const [ name, size ] of Object.entries( settings.allImageSizes || {} ) ) {
			let skip = disabledSizes.includes( name );
			let alone = false;
			if ( skip && ! webpOnly ) {
				const wants = sizeFormats( name );
				alone = wants.webp || wants.avif;
				skip = ! alone;
			}
			if ( skip ) {
				continue;
			}
			const w = parseInt( size.width, 10 ) || 0;
			const h = parseInt( size.height, 10 ) || 0;
			if ( ! w && ! h ) {
				continue;
			}
			if ( size.crop && w && h ) {
				// WordPress's rule (image_resize_dimensions): a crop box is
				// made whenever the image is larger than it in EITHER
				// direction, clamped to the image on the other — a 2560x1920
				// image still gets Divi's 2880x1800 box, as 2560x1800.
				if ( origW > w || origH > h ) {
					planned.push( { name, width: Math.min( w, origW ), height: Math.min( h, origH ), crop: true, alone } );
				}
			} else if ( ( w && origW > w ) || ( h && origH > h ) ) {
				planned.push( { name, width: w || 0, height: h || 0, crop: false, alone } );
			}
		}
		return planned;
	}

	/* A size in its own next-gen format, with no base-format file of that size
	 * (every size in WebP-only; a size off in Base but ticked for WebP or AVIF
	 * otherwise): the size IS its WebP when the WebP column ticks it, else its
	 * AVIF (photo-150x150.avif); an AVIF rides beside a WebP size per the AVIF
	 * column. Cut from the base pixels. A worker crash skips just this size. */
	async function cutAloneSize( size, cut, fileName, item, parts, vipsOptions, onProgress, baseW, baseH ) {
		const format = sizeFormats( size.name ).webp ? 'webp' : 'avif';
		let result;
		try {
			result = await cutSize( fileName + '@' + size.name, cut, format, vipsOptions );
		} catch ( error ) {
			if ( error.fpigWorkerCrash && ! error.fpigEngineDown ) {
				fpigLog( 1, `${ format } size ${ size.name } skipped for ${ fileName }: ${ error.message }` );
				return;
			}
			throw error;
		}
		if ( result.width >= baseW && result.height >= baseH ) {
			return;
		}
		const fileId = crypto.randomUUID();
		parts.push( { fileId, blob: new Blob( [ result.buffer ], { type: 'image/' + format } ) } );
		item.sizes[ size.name ] = { fileId, width: result.width, height: result.height };
		if ( 'webp' === format ) {
			await makeCompanions( null, cut.type, result.buffer.byteLength, 'size:' + size.name, item, parts, vipsOptions, onProgress, result.buffer.byteLength, [ 'avif' ], cut );
		}
	}

	/**
	 * Run the vips work for one file. Returns { item, parts } where parts
	 * are the chunk streams: [{ fileId, blob }].
	 */
	/** Output quality for a type: JPG and PNG have their own settings (desktop parity). */
	/* JPG quality applies to the generated sizes whatever Optimize says,
	 * as in the desktop app; the PNG options (quality, Lossless) are part
	 * of optimizing, so with Optimize off PNG sizes are encoded the way
	 * core would (full colour). */
	function optimizing() {
		return !! mediaConfig.optimizeOriginal;
	}
	function qualityFor( mimeType ) {
		if ( 'image/png' === mimeType ) {
			return ( optimizing() ? parseInt( mediaConfig.pngQuality, 10 ) || 82 : parseInt( settings.imageDefaultQuality, 10 ) || 82 ) / 100;
		}
		return ( parseInt( mediaConfig.jpgQuality, 10 ) || 82 ) / 100;
	}

	/* One file through the pipeline. If the image engine turns out not to
	 * start on this device mid-file, the file goes through once more the
	 * server way (the original as-is, WordPress makes the sizes), and every
	 * file after it takes that path from the start. */
	async function processFile( file, opts, onProgress ) {
		try {
			return await processFileInner( file, opts, onProgress );
		} catch ( error ) {
			if ( error && error.fpigEngineDown && vipsEngineDown && ! opts.engineDownRetry ) {
				fpigLog( 1, `${ file.name }: re-running the server way after the image engine failed to start` );
				return processFileInner( file, { ...opts, engineDownRetry: true }, onProgress );
			}
			throw error;
		}
	}

	async function processFileInner( file, opts, onProgress ) {
		const vipsOptions = {
			quality: qualityFor( file.type ),
			stripMeta: settings.imageStripMeta !== false,
			dataMining: mediaConfig.dataMining || '', // the IPTC Data Mining statement, on every file the engine writes
			maxBitdepth: settings.imageMaxBitDepth || 16,
			// Progressive JPEG/PNG, matching the desktop app's default.
			interlaced: true,
			// Lossless PNG (desktop's "Lossless png"): keep full colour instead
			// of the palette quantisation the worker applies by default. Only
			// PNG saves read it; JPEG ignores it and companions override it.
			lossless: ! optimizing() || !! mediaConfig.pngLossless,
		};

		const isImage = /^image\//.test( file.type );
		// WebP-only (the default): the base at the user's own upload dimensions
		// and every size are written as WebP, and no JPEG/PNG file is uploaded.
		// Needs WebP on and a working worker; otherwise it stands down and the
		// ordinary path keeps the originals.
		let webpOnly = false; // Pro: WebP only (drop the JPEG/PNG base); the Free plugin has no such path
		let fileName = file.name;
		let fileType = file.type;
		let workingBlob = file;
		// WebP-only fast path (Pro): with no watermark and no AVIF, the
		// Optimize resize writes the WebP base itself, and every size is cut
		// from it straight to WebP — one engine call per output instead of a
		// JPEG that is then decoded again and re-encoded. Watermark keeps the
		// JPEG base the mark is drawn on; AVIF keeps its source-pixel rule.
		let directWebp = false;
		let baseIsWebp = false; // the optimize step produced the WebP base
		let webpOpts = null;
		// WebP-only writes .webp, so the name must be the .webp name from here on.
		// (In Pro the overwrite lookup below uses it to find a prior WebP-only
		// upload.) The source pixels still decode as fileType (unchanged).

		// PNG→JPG conversion first: everything downstream (overwrite lookup,
		// watermark, sizes, companions) must see the .jpg identity.
		// PNG→JPG is part of optimizing, as in the desktop app: off with it.
		if ( isImage && 'image/png' === fileType && mediaConfig.optimizeOriginal && mediaConfig.pngToJpg && ! webpOnly && clientSideSupported && settings.vipsWorkerUrl && ! vipsWorkerBroken ) {
			onProgress( __( 'converting PNG to JPG' ) );
			try {
				const converted = await vipsConvert( await file.arrayBuffer(), 'image/png', 'image/jpeg', {
					quality: qualityFor( 'image/jpeg' ),
					stripMeta: settings.imageStripMeta !== false,
					dataMining: mediaConfig.dataMining || '',
					interlaced: true,
					background: hexToRgb( mediaConfig.pngBackground ),
					skipIfAlpha: false === mediaConfig.pngToJpgAll,
				} );
				if ( ! converted.skipped ) {
					fileName = fileName.replace( /\.png$/i, '' ) + '.jpg';
					fileType = 'image/jpeg';
					workingBlob = new Blob( [ converted.buffer ], { type: fileType } );
					vipsOptions.quality = qualityFor( fileType ); // sizes now save as JPEG
				}
			} catch ( error ) {
				if ( ! error.fpigWorkerCrash || error.fpigEngineDown ) {
					throw error;
				}
				fpigLog( 1, `png→jpg skipped for ${ fileName }: ${ error.message }` );
			}
		}

		// Dates, desktop semantics. FILE DATE picks the uploads/YYYY/MM
		// folder (Current = now, File = the file's mtime, Custom = the
		// picked date). The post date (the library's date) is its own choice
		// in Pro: "Set post date" on makes it now, the file's mtime, or the
		// post date's own custom date, on any run — so a batch can be filed
		// under a directory of its own and still list as today's import. Off,
		// a NEW entry's post date follows the file date and an OVERWRITTEN
		// entry keeps the date it has.
		const dayTs = ( ymd ) => ymd ? Math.round( new Date( ymd + 'T12:00:00' ).getTime() / 1000 ) || 0 : 0;
		const dateMode = opts.fileDateMode || 'current';
		const fileMtime = Math.round( file.lastModified / 1000 ) || 0;
		const pathMtime = 'custom' === dateMode ? dayTs( opts.customDate ) : 0;
		let postMode = 'Current';
		let postMtime = 0;
		let followFileDate = true;
		if ( followFileDate && 'file' === dateMode ) {
			postMode = 'File';
		} else if ( followFileDate && 'custom' === dateMode ) {
			postMode = 'Custom';
			postMtime = pathMtime;
		}

		const item = {
			fileName,
			fileDateMode: dateMode,
			pathMtime,
			fileMtime,
			postMode,
			postMtime,
			folders: opts.folders || {},
		};
		const parts = [];


		// Non-images (video, audio, PDF, archives, …) skip all image work and
		// pass straight through as a single chunk stream; the server validates
		// against WP's allowed mime types and reads their metadata itself.
		if ( ! isImage ) {
			item.width = 0;
			item.height = 0;
			item.sizes = {};
			item.original = { fileId: crypto.randomUUID() };
			parts.push( { fileId: item.original.fileId, blob: file } );
			return { item, parts };
		}
		// Browser processing off (Advanced), or no isolated context: the
		// original goes up untouched through the same packed batches and
		// WordPress makes the sizes on the server, its own way.
		if ( ! clientSideSupported || vipsEngineDown ) {
			onProgress( vipsEngineDown
				? __( 'image engine unavailable on this device; uploading the original, the server makes the sizes' )
				: __( 'uploading the original; the server makes the sizes' ) );
			item.width = 0;
			item.height = 0;
			item.sizes = {};
			item.serverSizes = true;
			item.original = { fileId: crypto.randomUUID() };
			parts.push( { fileId: item.original.fileId, blob: file } );
			return { item, parts };
		}

		let buffer = await workingBlob.arrayBuffer();
		let origW;
		let origH;
		try {
			( { width: origW, height: origH } = await imageDimensions( workingBlob ) );
		} catch ( error ) {
			// A type the browser decodes as a rule (JPEG, PNG, GIF, WebP, AVIF)
			// that will not decode is a corrupt file: fail it, as core's
			// uploader would reject it. A type the browser never decodes
			// (TIFF, some HEIC) goes up as-is, the way a non-image does, so it
			// still lands in the library — as core keeps it — with a note.
			if ( BROWSER_DECODED_TYPES.has( fileType ) ) {
				throw error;
			}
			fpigLog( 2, `${ fileName }: browser cannot decode it, uploaded as-is (${ ( error && error.message ) || error })` );
			item.width = 0;
			item.height = 0;
			item.sizes = {};
			item.original = { fileId: crypto.randomUUID() };
			item.stats = { inBytes: file.size, outBytes: file.size, optimizeSkipped: __( 'this browser cannot decode the image type, uploaded as-is' ) };
			parts.push( { fileId: item.original.fileId, blob: file } );
			return { item, parts };
		}

		let optimizeSkipped = '';
		// Optimize Original: re-encode in the browser (autorotate + optional
		// width/height cap + quality); the result becomes the "original".
		if ( isImage && mediaConfig.optimizeOriginal && clientSideSupported && settings.vipsWorkerUrl && vipsWorkerBroken ) {
			optimizeSkipped = vipsWorkerBrokenReason
				? sprintf( __( 'image workers unavailable (%s)' ), vipsWorkerBrokenReason )
				: __( 'image workers unavailable' );
		}
		if ( isImage && mediaConfig.optimizeOriginal && clientSideSupported && settings.vipsWorkerUrl && ! vipsWorkerBroken ) {
			onProgress( __( 'optimizing original' ) );
			try {
				let capW = 0; // Resize image (Pro): fit the original within W×H; Free optimizes at its own dimensions
				let capH = 0;
				const optimized = await vipsResize(
					fileName + '@optimize',
					buffer,
					fileType,
					// 0/0 = no cap: the worker re-encodes at the file's own size.
					{ width: capW, height: capH },
					{
						...vipsOptions,
						quality: qualityFor( fileType ),
						stripMeta: mediaConfig.removeMetadata !== false,
						noRotate: false === mediaConfig.autoRotate,
						noCoreFallback: true, // Optimize is bundled-worker only.
						...( directWebp ? { ...webpOpts, outputType: 'image/webp' } : {} ),
					}
				);
				buffer = optimized.buffer;
				origW = optimized.width;
				origH = optimized.height;
				baseIsWebp = directWebp;
				workingBlob = new Blob( [ buffer ], { type: baseIsWebp ? 'image/webp' : fileType } );
			} catch ( error ) {
				if ( ! error.fpigWorkerCrash || error.fpigEngineDown ) {
					throw error;
				}
				fpigLog( 1, `optimize skipped for ${ fileName }: ${ error.message }` );
				optimizeSkipped = error.fpigSameCallCrash
					? __( 'image worker crashed twice on this file (usually too large for the browser worker)' )
					: __( 'image worker crashed' );
			}
		}
		item.width = origW;
		item.height = origH;

		// Watermark the base image first; sub-sizes are cut from the marked
		// buffer below, so they inherit it at full quality.
		let originalBlob = workingBlob;
		let marked = false;

		// Run totals are added in onDone, so files that fail to upload never
		// count toward the summary's savings figure.
		item.stats = { inBytes: file.size, outBytes: originalBlob.size, optimizeSkipped };

		item.original = { fileId: crypto.randomUUID() };
		item.companions = [];
		parts.push( { fileId: item.original.fileId, blob: originalBlob } );
		await makeCompanions( buffer, fileType, originalBlob.size, 'original', item, parts, vipsOptions, onProgress, file.size );

		// No threshold downscale: core's "-scaled" copy is off by design; the
		// only dimension cap is Optimize Original's Resize Image, so sizes
		// are cut from the (optimised) original itself.
		const baseW = origW;
		const baseH = origH;

		// Sub-sizes. A size ticked in Base is a file in the base's format, with
		// its WebP/AVIF beside it; a size off in Base but ticked for WebP or AVIF
		// is made in that format alone. Every WebP/AVIF is cut from the base
		// pixels, never re-encoded from the size's JPEG or PNG.
		item.sizes = {};
		const planned = plannedSizes( baseW, baseH );
		for ( let i = 0; i < planned.length; i++ ) {
			const size = planned[ i ];
			onProgress( sprintf( __( 'generating %1$s (%2$d/%3$d)' ), size.name, i + 1, planned.length ) );
			const cut = { buffer, type: fileType, resize: { width: size.width, height: size.height, crop: size.crop } };
			if ( size.alone ) {
				if ( settings.vipsWorkerUrl && ! vipsWorkerBroken ) {
					await cutAloneSize( size, cut, fileName, item, parts, vipsOptions, onProgress, baseW, baseH );
				}
				continue;
			}
			const result = await vipsResize( fileName + '@' + size.name, buffer, fileType, cut.resize, vipsOptions );
			// "down" fit can return original dimensions for borderline sizes; skip those.
			if ( result.width >= baseW && result.height >= baseH ) {
				continue;
			}
			const blob = new Blob( [ result.buffer ], { type: fileType } );
			item.sizes[ size.name ] = { fileId: crypto.randomUUID(), width: result.width, height: result.height };
			parts.push( { fileId: item.sizes[ size.name ].fileId, blob } );
			await makeCompanions( result.buffer, fileType, blob.size, 'size:' + size.name, item, parts, vipsOptions, onProgress, blob.size, [ 'webp', 'avif' ], cut );
		}

		return { item, parts };
	}

	/* ------------------------------------------------------------------ *
	 * Chunked batcher — desktop-app semantics. Every file part is a chunk
	 * stream: small files are single chunks, large originals span batches.
	 * Chunk payloads are PACKED into concatenated buffer form fields (b0,
	 * b1, …), so a batch of hundreds of files uses a couple of file fields;
	 * each chunk entry in the batch JSON names its buffer and byte range.
	 * The batch flushes when the packed bytes reach the budget (~25MB), and
	 * the item entry rides in the batch carrying its last chunk. Up to
	 * "Upload streams" batches POST concurrently (Me Up desktop uses 2);
	 * chunk order per stream is kept by never posting a batch that touches
	 * a stream still in flight.
	 * ------------------------------------------------------------------ */

	const MAX_BATCH_BYTES = settings.maxBatchBytes || 25 * 1024 * 1024;
	const MAX_BATCH_ENTRIES = 300;
	// One buffer field must stay under the per-file upload limit.
	// Halved when PHP refuses a batch anyway (413): the limit the admin page
	// reports need not be the one in force at the REST URL.
	let maxBufferBytes = Math.max( 1024 * 1024, Math.floor( ( settings.maxUploadFileSize || MAX_BATCH_BYTES ) * 0.9 ) );
	const MIN_BUFFER_BYTES = 512 * 1024;

	/* Advanced throttling config — seeded from the server, updated by the
	 * Advanced panel. Overrides can only LOWER the server-derived budgets. */
	let advancedConfig = settings.advanced || {};

	function effectiveBatchBytes() {
		const override = ( parseInt( advancedConfig.batchBytesMB, 10 ) || 0 ) * 1048576;
		return override > 0 ? Math.min( override, MAX_BATCH_BYTES ) : MAX_BATCH_BYTES;
	}
	/* Adaptive batch size (desktop idea: keep each batch's upload around a
	 * target time). Every batch's wire speed (bytes / time outside the
	 * server) feeds a smoothed estimate; the next batch is sized to take
	 * batchTargetSec at that speed, never above the Batch size limit and
	 * never below 2MB. A fast link is capped by the limit as before; a slow
	 * one gets smaller, faster-landing batches instead of minute-long POSTs.
	 * Reset per run. The first batch of a run goes out at HALF the limit to
	 * test the waters (the desktop does the same): a slow link is found out
	 * on a 12MB batch, not a 25MB one, and the measurement sizes the rest. */
	let wireSpeedEma = 0;      // bytes per ms, smoothed
	/* The server's share of each batch's wall time, smoothed. Every batch is
	 * a full WordPress boot plus the per-item work, so on a shared host more
	 * lanes and smaller batches burst the account's CPU cap and get throttled.
	 * A low share means the wire is the limit and lanes are free to fill;
	 * a high share means the server is the limit, so batches stay full and
	 * the lanes drop back. */
	let serverShareEma = 0;
	function noteServerShare( serverMs, totalMs ) {
		if ( totalMs < 50 ) {
			return;
		}
		const share = Math.min( 1, serverMs / totalMs );
		serverShareEma = serverShareEma ? serverShareEma * 0.7 + share * 0.3 : share;
	}
	const SERVER_IDLE_SHARE = 0.25; // below this the wire is the bottleneck
	let adaptiveBatchBytes = 0; // 0 = nothing measured yet this run
	/* What a run is going to send, estimated from the staged files for the
	 * log: optimize halves the original, the sizes add about a third of
	 * the base, WebP shadows come out about 70% of what they shadow and
	 * AVIF about 50%; non-images travel as they are. Batches are NOT
	 * planned from it any more: a cap of a third of each lane's share only
	 * multiplied the WordPress boots (an 84 MB run over two lanes went
	 * out as 14 MB batches, six boots where four would do), and a free
	 * lane takes a partial batch on its own, so the batch size is the
	 * limit, shrunk only when the wire cannot land it in batchTargetSec. */
	function estimateRunBytes( files ) {
		let total = 0;
		for ( const f of files ) {
			if ( ! /^image\//.test( f.type || '' ) ) {
				total += f.size;
				continue;
			}
			let base = f.size;
			let out = base * 1.3;
			if ( formatsConfig.addWebp ) {
				out += base * 1.3 * 0.7;
			}
			if ( formatsConfig.addAvif ) {
				out += base * 1.3 * 0.5;
			}
			total += out;
		}
		return total;
	}
	const TAIL_SPLIT_MIN_MS = 10000; // split the tail, and fill lanes with partial batches, only when a full batch on one lane takes longer than this
	/* A lane slow enough that idle lanes matter: a full batch on one lane at
	 * the measured speed would take over TAIL_SPLIT_MIN_MS. Bluehost yes
	 * (two minutes); the sandbox (five seconds) and a local site (under one)
	 * no, where partial batches only multiply boots and never overlap. */
	function slowLaneNow() {
		return !! wireSpeedEma && ( Math.min( effectiveBatchBytes(), inputTimeCap() ) / wireSpeedEma ) > TAIL_SPLIT_MIN_MS;
	}
	let runPlanBytes = 0; // estimated bytes this run sends (0 = unknown)
	let runSentBytes = 0; // bytes dispatched so far this run
	function planBatches( files ) {
		runPlanBytes = estimateRunBytes( files );
		runSentBytes = 0;
		fpigLog( 2, `run plan: ~${ mb( runPlanBytes ) } MB to send, batches up to ${ mb( effectiveBatchBytes() ) } MB` );
	}
	const BATCH_TARGET_SEC = 30; // Fixed, like the desktop app: each batch upload aims to land in about this long.
	function batchTargetSec() {
		return BATCH_TARGET_SEC;
	}
	/* PHP's max_input_time is the seconds it allows a request body to
	 * arrive; production php.ini ships it at 60, and a body that takes
	 * longer is dropped with no useful error. On a lane measured at
	 * 0.25 MB/s that is a 15 MB batch. The cap: what the measured lane
	 * carries in that time less a five-second margin. Unknown speed (the
	 * first batch) is already half size. */
	function inputTimeCap() {
		const limit = settings.host && settings.host.limits ? parseInt( settings.host.limits.max_input_time, 10 ) || 0 : 0;
		if ( limit <= 0 || ! wireSpeedEma ) {
			return Infinity;
		}
		return Math.max( 2 * 1048576, Math.floor( wireSpeedEma * Math.max( 10, limit - 5 ) * 1000 ) );
	}
	function dynamicBatchBytes() {
		let cap = Math.min( effectiveBatchBytes(), inputTimeCap() );
		// The tail of a run: once processing is done and the queue is
		// draining, what is left is cut into one share per free lane, so the
		// last bytes cross on every lane at once instead of one full batch
		// crawling alone on a throttled stream (Bluehost: a 25 MB batch on
		// one 0.21 MB/s lane is two minutes with five lanes idle).
		// The split has to start before the queue drains: on six lanes, six
		// full batches can be in flight when processing ends, and they finish
		// at different moments, idling lanes one by one for the last hundred
		// seconds. So once the run's remaining bytes (estimated at the start,
		// less what has gone out) are under one full batch per lane, every
		// batch is cut to an equal share per lane.
		// Only where a lane is slow enough for idle lanes to matter: a full
		// batch on one measured lane taking over TAIL_SPLIT_MIN_MS (Bluehost:
		// two minutes). On a fast link (the sandbox: five seconds, MAMP: under
		// one) the split would only multiply boots, so it stays off.
		const lanes = uploadStreams();
		const slowLane = slowLaneNow();
		// The tail split only earns its keep with more than one lane: cutting
		// the last bytes into a share per lane lets them all finish together
		// instead of one full batch crawling alone. Free runs a single lane,
		// where there is no idle lane to fill — shrinking the cap there only
		// dribbles the tail out as small batches (each its own WordPress boot),
		// so it stays off and one lane sends the fewest, fullest batches the
		// host's input-time cap allows.
		if ( lanes > 1 && slowLane && runPlanBytes ) {
			const remaining = Math.max( queuedChunkBytes(), runPlanBytes - runSentBytes );
			if ( remaining < lanes * cap ) {
				cap = Math.min( cap, Math.max( 2 * 1048576, Math.ceil( remaining / lanes ) ) );
			}
		}
		if ( lanes > 1 && slowLane && forceDrain ) {
			const freeLanes = Math.max( 1, lanes - inFlight.size );
			cap = Math.min( cap, Math.max( 2 * 1048576, Math.ceil( queuedChunkBytes() / freeLanes ) ) );
		}
		if ( ! batchTargetSec() ) {
			return cap;
		}
		if ( ! adaptiveBatchBytes ) {
			// First batch: half the limit, a guess. The link check's remembered
			// one-stream rate to this host can only make it SMALLER (Bluehost:
			// 6–8 MB, not 12.5 on a lane that takes 46 s for 12.5), never
			// bigger: a host's stream rate travels with the host, but the line
			// changes between work, home and a café, and on a thin line the
			// half-limit guess is already the larger risk. The second batch
			// adapts either way.
			let first = Math.floor( cap / 2 );
			return Math.max( 2 * 1048576, first );
		}
		return Math.max( 2 * 1048576, Math.min( cap, adaptiveBatchBytes ) );
	}
	function noteBatchWire( bytes, wireMs ) {
		if ( ! batchTargetSec() || wireMs < 50 || bytes < 256 * 1024 ) {
			return; // too small or too quick to say anything about the link
		}
		const speed = bytes / wireMs;
		wireSpeedEma = wireSpeedEma ? wireSpeedEma * 0.7 + speed * 0.3 : speed;
		adaptiveBatchBytes = Math.round( wireSpeedEma * batchTargetSec() * 1000 );
	}
	function effectiveBatchEntries() {
		const override = parseInt( advancedConfig.maxBatchEntries, 10 ) || 0;
		return override > 0 ? Math.min( override, MAX_BATCH_ENTRIES ) : MAX_BATCH_ENTRIES;
	}
	// A chunk must fit a batch on its own with headroom for other entries.
	function chunkBytes() {
		return Math.max( 256 * 1024, Math.min( Math.floor( effectiveBatchBytes() * 0.75 ), maxBufferBytes ) );
	}

	const sleep = ( ms ) => new Promise( ( resolve ) => setTimeout( resolve, ms ) );

	/* Run-state signal. The waits on the run path (backpressure, pause,
	 * offline) resolve from events instead of timer polls: a hidden tab is
	 * where Chrome aligns timers to a second and, after five minutes, lets
	 * a chained one fire once a minute — a 300ms poll there became a
	 * minute per wait. Workers and uploads are never throttled, so with
	 * the waits event-driven a background run keeps its speed. Anything
	 * that changes what a wait looks at calls wakeRunWaiters(); a slow
	 * fallback re-check guards against a missed wake. */
	const runWaiters = new Set();
	function wakeRunWaiters() {
		for ( const check of [ ...runWaiters ] ) {
			check();
		}
	}
	function waitUntil( ready, fallbackMs = 5000 ) {
		if ( ready() ) {
			return Promise.resolve();
		}
		return new Promise( ( resolve ) => {
			let timer = 0;
			const check = () => {
				if ( ! ready() ) {
					return;
				}
				runWaiters.delete( check );
				clearTimeout( timer );
				resolve();
			};
			const fallback = () => {
				check();
				if ( runWaiters.has( check ) ) {
					timer = setTimeout( fallback, fallbackMs );
				}
			};
			runWaiters.add( check );
			timer = setTimeout( fallback, fallbackMs );
		} );
	}
	window.addEventListener( 'online', wakeRunWaiters );

	/* ------------------------------------------------------------------ *
	 * Client log — level-gated ring buffer (0 Off · 1 Errors · 2 Info ·
	 * 3 Verbose), downloadable from the Advanced panel.
	 * ------------------------------------------------------------------ */

	const clientLog = [];
	const CLIENT_LOG_CAP = 2000;

	/* The user is adding entries to the media library, so the summary
	 * speaks of entries, not files, and gives the elapsed time as h/m/s. */
	function formatDuration( seconds ) {
		const total = Math.round( Number( seconds ) || 0 );
		const hrs = Math.floor( total / 3600 );
		const mins = Math.floor( ( total % 3600 ) / 60 );
		const secs = total % 60;
		const parts = [];
		if ( hrs ) {
			parts.push( sprintf( __( '%dh' ), hrs ) );
		}
		if ( hrs || mins ) {
			parts.push( sprintf( __( '%dm' ), mins ) );
		}
		parts.push( sprintf( __( '%ds' ), secs ) );
		return parts.join( ' ' );
	}
	function entriesLine( count, replaced, seconds ) {
		const added = Math.max( 0, count - replaced );
		const when = formatDuration( seconds );
		const n = ( c ) => c.toLocaleString();
		if ( replaced && added ) {
			return sprintf( __( 'Media library: %1$s entries added and %2$s replaced in %3$s.' ), n( added ), n( replaced ), when );
		}
		if ( replaced ) {
			return sprintf( 1 === replaced ? __( 'Media library: %1$s entry replaced in %2$s.' ) : __( 'Media library: %1$s entries replaced in %2$s.' ), n( replaced ), when );
		}
		return sprintf( 1 === added ? __( 'Media library: %1$s entry added in %2$s.' ) : __( 'Media library: %1$s entries added in %2$s.' ), n( added ), when );
	}

	function fpigLog( level, message ) {
		if ( ( parseInt( advancedConfig.clientLogLevel, 10 ) || 0 ) < level ) {
			return;
		}
		const labels = { 1: 'ERROR', 2: 'INFO', 3: 'DEBUG' };
		clientLog.push( `[${ new Date().toISOString() }] ${ labels[ level ] || 'INFO' } ${ message }` );
		if ( clientLog.length > CLIENT_LOG_CAP ) {
			clientLog.splice( 0, clientLog.length - CLIENT_LOG_CAP );
		}
	}

	const throttleState = { startedAt: 0, bytesSent: 0, itemsSent: 0, lastPauseAt: Date.now() };
	// True while the "pause every N seconds" interval is sleeping; the
	// progress bars turn amber for it, like the desktop's meup-paused state.
	let throttlePaused = false;
	// > 0 while a Server-IO / files-per-second wait is sleeping between
	// batches. On a slow-limited run most of the wall time is this wait, and
	// with the lane bars faded between batches the card looked idle — as if
	// nothing was uploading. Counted (not a bool) because lanes wait in
	// parallel; the progress title reads it to show a "holding" line naming
	// whichever limits (MB/s, files/s, or both) are in force.
	let throttleHolds = 0;

	/** Delay between batches enforcing rate / files-per-second / pause knobs.
	 * Returns the waits it imposed (ms) so the batch log can show them, the
	 * way the desktop log shows file waits and disk I/O waits. */
	async function applyThrottles( batchBytes, batchItems ) {
		const now = Date.now();
		if ( ! throttleState.startedAt ) {
			throttleState.startedAt = now;
		}
		throttleState.bytesSent += batchBytes;
		throttleState.itemsSent += batchItems;

		const waits = { enabled: false, ioWaitMs: 0, fileWaitMs: 0 };
		let waitMs = 0;
		const elapsedMs = Date.now() - throttleState.startedAt;

		const rate = parseFloat( advancedConfig.maxRateMBps ) || 0;
		if ( rate > 0 ) {
			waits.enabled = true;
			const requiredMs = ( throttleState.bytesSent / ( rate * 1048576 ) ) * 1000;
			waits.ioWaitMs = Math.max( 0, Math.round( requiredMs - elapsedMs ) );
			waitMs = Math.max( waitMs, requiredMs - elapsedMs );
		}

		const fps = parseInt( advancedConfig.maxFilesPerSec, 10 ) || 0;
		if ( fps > 0 ) {
			waits.enabled = true;
			const requiredMs = ( throttleState.itemsSent / fps ) * 1000;
			waits.fileWaitMs = Math.max( 0, Math.round( requiredMs - elapsedMs ) );
			waitMs = Math.max( waitMs, requiredMs - elapsedMs );
		}

		if ( waitMs > 0 ) {
			// Honour the whole wait, however long, in short slices — a single
			// sleep capped at 60s silently under-throttled anything longer:
			// the batch finished early, the pump sent the next one, its bytes
			// pushed the cumulative target further out, and the deficit ran
			// away (the ioWait line climbing 97s → 124s → …), so the set rate
			// was never actually held. Slicing keeps Stop responsive without
			// a cap that breaks the limiter.
			const holdUntil = Date.now() + waitMs;
			throttleHolds++;
			notifyProgress( true );
			try {
				for ( let remain = waitMs; remain > 0 && ! runControl.stopped; remain = holdUntil - Date.now() ) {
					await sleep( Math.min( remain, 1000 ) );
				}
			} finally {
				throttleHolds = Math.max( 0, throttleHolds - 1 );
				notifyProgress( true );
			}
		}
		return waits;
	}

	/* "Pause every N seconds for M seconds" is a run-level quiet period, not
	 * a per-batch delay: hosts that meter CPU over a window need the server
	 * to see nothing at all for the interval. Called by the dispatcher
	 * before each batch: when a pause is due, no new batch goes out, the
	 * uploads already in flight are allowed to land, and only then does
	 * the interval start. The bars turn amber only once the quiet period
	 * has actually begun, so amber never coincides with a live upload. */
	async function maybePauseInterval() {
		if ( ! advancedConfig.pauseEnabled || runControl.stopped ) {
			return;
		}
		const everyMs = ( parseInt( advancedConfig.pauseEverySec, 10 ) || 60 ) * 1000;
		if ( Date.now() - throttleState.lastPauseAt < everyMs ) {
			return;
		}
		const forMs = ( parseInt( advancedConfig.pauseForSec, 10 ) || 6 ) * 1000;
		const drainStart = performance.now();
		try {
			while ( inFlight.size && ! runControl.stopped ) {
				await Promise.race( [ ...inFlight ] ).catch( () => {} );
			}
			if ( runControl.stopped ) {
				return;
			}
			fpigLog( 2, `pause interval: in-flight uploads drained in ${ Math.round( performance.now() - drainStart ) }ms, pausing ${ forMs }ms` );
			throttlePaused = true;
			notifyProgress( true );
			await sleep( forMs );
		} finally {
			throttlePaused = false;
			notifyProgress( true );
			throttleState.lastPauseAt = Date.now();
		}
	}

	const sessionId = crypto.randomUUID();

	/* Session list (the desktop app keeps one in its local DB): every
	 * session this browser has uploaded under, until the server confirms
	 * its staging dir is gone. Sent before a run (cleans up after a crashed
	 * or stopped earlier run) and after a run finishes (cleans this one). */
	const SESSIONS_KEY = 'fpig-sessions';
	function rememberedSessions() {
		try {
			const list = JSON.parse( localStorage.getItem( SESSIONS_KEY ) || '[]' );
			return Array.isArray( list ) ? list.filter( ( s ) => s && s.id ) : [];
		} catch ( e ) {
			return [];
		}
	}
	function rememberSession( id ) {
		const list = rememberedSessions();
		if ( ! list.some( ( s ) => s.id === id ) ) {
			list.push( { id, at: Date.now() } );
			try {
				localStorage.setItem( SESSIONS_KEY, JSON.stringify( list ) );
			} catch ( e ) { /* storage unavailable */ }
		}
	}
	async function cleanupSessions( includeCurrent ) {
		const ids = rememberedSessions().map( ( s ) => s.id ).filter( ( id ) => includeCurrent || id !== sessionId );
		if ( ! ids.length ) {
			return;
		}
		try {
			const response = await apiFetch( { path: '/fpig/v1/sessions', method: 'POST', data: { sessions: ids } } );
			const removed = new Set( ( response && response.removed ) || [] );
			const keep = rememberedSessions().filter( ( s ) => ! removed.has( s.id ) );
			try {
				localStorage.setItem( SESSIONS_KEY, JSON.stringify( keep ) );
			} catch ( e ) { /* storage unavailable */ }
			fpigLog( 2, `sessions cleanup: asked ${ ids.length }, server removed ${ removed.size }` );
		} catch ( error ) {
			fpigLog( 1, `sessions cleanup failed: ${ ( error && error.message ) || error }` ); // best effort; tried again next run
		}
	}
	const wireQueue = []; // Ordered chunk/item wire entries not yet posted.
	let nextSlot = 1;

	/* Concurrent batch POSTs. The server appends chunks of one stream in
	 * strict offset order, so a batch whose streams overlap an in-flight
	 * POST is held back until that POST lands (a big file spanning many
	 * batches therefore serializes; batches of small files run side by
	 * side). The run's item processing keeps queueing meanwhile. */
	/* Upload lanes: six, always, and the queue decides how many carry
	 * anything. A lane takes a batch only when a full batch is waiting, so
	 * on a fast link the wire keeps up with the browser and one or two lanes
	 * do it all; on a slow link (Bluehost's Apache holds every HTTP/2 stream
	 * to ~0.25 MB/s) the queue builds and all six fill. Nothing tests,
	 * nothing is remembered. One one-way move per run: the server reports
	 * its own time per batch, and once that passes SERVER_IDLE_SHARE of the
	 * batch's wall time on a lane slow enough to fill (slowLaneNow()), the
	 * server is the limit, so lanes drop to two for the rest of the run (as
	 * they do on a 503, 429 or 508). Advanced can pin
	 * 2, 4 or 6. Partial batches to fill lanes happen only where a lane is
	 * slow (slowLaneNow()). */
	const STREAMS_HTTP1 = 2;
	const STREAMS_HTTP2 = 6;
	let uploadProtocol = '';
	// The link check's verdict line: one stream already carrying this share of
	// the line means the line, not the host, sets the pace (both builds).
	const LINK_LINE_SHARE = 0.7;
	/* The Free plugin uploads on one lane. (In the development tree the Pro
	 * definition below replaces this one.) */
	function uploadStreams() {
		return 1;
	}
	/* After a batch lands: the protocol for the log, and the server's share
	 * of batch time against the idle line. */
	function noteBatchLanes() {
		if ( ! uploadProtocol && window.performance && performance.getEntriesByType ) {
			const entries = performance.getEntriesByType( 'resource' ).filter( ( e ) => e.name.startsWith( settings.uploadUrl ) );
			const last = entries[ entries.length - 1 ];
			if ( last && last.nextHopProtocol ) {
				uploadProtocol = last.nextHopProtocol;
				if ( runStats ) {
					runStats.protocol = uploadProtocol;
				}
				fpigLog( 2, `upload protocol: ${ uploadProtocol }` );
			}
		}
	}
	/* Advanced "Image workers": a hard cap on the vips pool, 0 = auto (the
	 * core-count formula). Memory is the reason it exists: every worker
	 * holds a wasm heap that only grows (up to 1GB) and Chrome counts it
	 * against this tab's renderer — measured locally, 6 workers on large
	 * photos took the tab to ~3GB, and the user saw 8GB after a 1116-entry
	 * run. Fewer workers = less memory, slower processing. */
	function imageWorkersCap() {
		const n = parseInt( advancedConfig.imageWorkers, 10 );
		return n >= 1 && n <= 6 ? n : 0;
	}
	/* Network-failure monitor, modelled on the desktop app. Every batch or
	 * lookup POST has a fixed per-request timeout (REQUEST_TIMEOUT_MS, the
	 * desktop's uploader timeout). Any failed request — timeout, stall,
	 * network error, gateway error — is re-sent; the FIRST failure starts a
	 * clock and any successful request resets it. Only when failures have
	 * persisted longer than the Advanced "Upload timeout" without a good
	 * request (the desktop's window: 2 × request timeout + 10s = 370s) does
	 * the run stop with an upload network error. Four timeouts followed by
	 * one good upload therefore leave the run healthy. */
	const REQUEST_TIMEOUT_MS = 180000;
	const netMonitor = { since: 0, streak: 0 }; // wall-clock start of the current failure streak, and its length
	/** Consecutive failed requests since the last good one (≥ 1 while failing): drives the backoff ladder. */
	function netFailureStreak() {
		return Math.max( 1, netMonitor.streak );
	}
	function netWindowMs() {
		return ( parseInt( advancedConfig.uploadTimeoutSec, 10 ) || 370 ) * 1000;
	}
	/** Record a failed request; says whether the run must stop. */
	function noteRequestFailure() {
		networkRequestTotal++;
		netMonitor.streak++;
		const now = Date.now();
		if ( ! netMonitor.since ) {
			netMonitor.since = now;
			return { fatal: false, failingMs: 0 };
		}
		const failingMs = now - netMonitor.since;
		return { fatal: failingMs > netWindowMs(), failingMs };
	}
	function noteRequestSuccess() {
		networkRequestTotal++;
		netMonitor.since = 0;
		netMonitor.streak = 0;
		if ( networkErrorTotal ) {
			// Keep the badge's "failed / total" denominator current.
			window.dispatchEvent( new CustomEvent( 'fpig-network-error' ) );
		}
	}
	/** Stop the run after persistent network failure (desktop: 'Upload Network Error'). */
	/* Free limit hit mid-run: a soft stop. Entries already processed still
	 * upload (their files were reserved under the limit); every entry not yet
	 * started is marked stopped, the queue drains, and the summary carries
	 * the reason. Unlike stopRun() nothing queued for upload is dropped. */

	function stopRunForNetwork( reason ) {
		if ( runStats && ! runStats.stopReason ) {
			runStats.stopReason = reason;
		}
		runControl.networkStopped = true; // the request itself failed: its files read as failed, not stopped
		if ( runStats ) {
			runStats.networkStopped = true; // the card titles itself "Upload Network Error"
		}
		stopRun();
		if ( runControl.onNetworkStop ) {
			runControl.onNetworkStop( reason );
		}
	}

	/* Auto-retry. A batch POST that never got a usable response is re-sent
	 * with the same slots and a `retry` counter; the server treats chunk
	 * writes idempotently and replays the recorded result of any item the
	 * earlier attempt already completed (see rest-upload.php). Only failures
	 * of the whole POST are retried — per-entry errors in a good response are
	 * deterministic server verdicts. */
	// 508 is CloudLinux's "Resource Limit Is Reached" (entry processes, on
	// shared hosts): a refusal to retry, never a failure, and a reason to
	// drop lanes like 503 and 429. Its body is an HTML page, not JSON.
	const RETRYABLE_STATUSES = [ 408, 425, 429, 500, 502, 503, 504, 508 ];
	function classifyBatchFailure( error ) {
		if ( ! error ) {
			return { retry: false, reason: __( 'unknown error' ) };
		}
		if ( 'AbortError' === error.name ) {
			// Per-request timeout; the network monitor decides if the run stops.
			return { retry: true, reason: error.message || __( 'timed out' ), short: __( 'timed out' ) };
		}
		if ( 'fpig_stalled' === error.code ) {
			return { retry: true, reason: error.message, short: __( 'stalled' ) };
		}
		if ( 'offline_error' === error.code || ( 'fetch_error' === error.code && 'onLine' in navigator && ! navigator.onLine ) ) {
			// The browser reported navigator.onLine === false.
			return { retry: true, reason: __( 'offline' ) };
		}
		if ( 'fetch_error' === error.code || error instanceof TypeError || 'NetworkError' === error.name ) {
			// No response at all, so no status to name: the browser reports
			// only that the connection went. Say where it went — mid-upload
			// with how much had left, or after the body was in and the server
			// never answered — which is what tells a throttled host from a
			// dropped line.
			return { retry: true, reason: error.fpigPhase ? sprintf( __( 'connection lost while %s' ), error.fpigPhase ) : __( 'network error' ), short: __( 'connection lost' ) };
		}
		if ( 'rest_cookie_invalid_nonce' === error.code ) {
			// Session nonce rotated during a long run; a fresh one was fetched.
			return { retry: true, reason: __( 'session expired, renewed' ) };
		}
		if ( 'fpig_login_expired' === error.code ) {
			return { retry: true, loginExpired: true, reason: __( 'WordPress login expired — log in again in another tab, then press Resume' ) };
		}
		const status = error.data && error.data.status;
		if ( 413 === status || [ 'fpig_buffer_too_large', 'fpig_missing_buffer', 'fpig_post_too_large' ].includes( error.code ) ) {
			// The server (PHP, a proxy, a security module) refused the batch
			// for its size: smaller batches, not the same one again.
			return { retry: true, shrink: true, reason: error.message || __( 'request too large for the server' ) };
		}
		if ( 507 === status || 'fpig_server_disk' === error.code ) {
			return { retry: false, stop: true, reason: error.message || __( 'the server is out of disk space' ) };
		}
		if ( 508 === status ) {
			return { retry: true, reason: __( 'server resource limit reached (508)' ), short: 'HTTP 508' };
		}
		if ( 'invalid_json' === error.code ) {
			// Proxy/gateway error page or a PHP crash mid-response. The status
			// is the useful part when there is one: "503" says the host pushed
			// back, "200" says PHP died mid-answer.
			return { retry: true, reason: status ? sprintf( __( 'server answered %d with an error page' ), status ) : __( 'bad response from server' ), short: status ? `HTTP ${ status }` : '' };
		}
		if ( RETRYABLE_STATUSES.includes( status ) ) {
			return { retry: true, reason: sprintf( __( 'server error %d' ), status ), short: `HTTP ${ status }` };
		}
		return { retry: false, reason: error.message || error.code || String( error ) };
	}
	/* The batch POST goes through XMLHttpRequest instead of fetch for one
	 * reason: upload progress. fetch is opaque while a body is being sent,
	 * so a dead connection could only be noticed at the full request timeout
	 * (370s by default) and a timeout could not say what it was waiting for.
	 * With progress events the rows show how far each file has got, a stalled
	 * upload is abandoned after UPLOAD_STALL_MS without progress, and the
	 * per-request timeout (REQUEST_TIMEOUT_MS) bounds the whole request;
	 * both are retried under the network monitor above. */
	const UPLOAD_STALL_MS = 60000;
	const mb = ( bytes ) => ( bytes / 1048576 ).toFixed( 1 );
	function restNonce() {
		const mw = apiFetch && apiFetch.nonceMiddleware;
		return ( mw && mw.nonce ) || settings.restNonce || '';
	}
	/* Fetch a fresh REST nonce. Returns false when none came back — the
	 * nonce endpoint answers "0" once the WordPress login has ended, and
	 * retrying with the stale nonce would fail the same way for ever. */
	async function refreshRestNonce() {
		const endpoint = apiFetch && apiFetch.nonceEndpoint;
		if ( ! endpoint ) {
			return false;
		}
		try {
			const res = await fetch( endpoint, { credentials: 'same-origin', cache: 'no-store' } );
			const nonce = ( await res.text() ).trim();
			if ( res.ok && /^[a-f0-9]{8,}$/i.test( nonce ) && apiFetch.nonceMiddleware ) {
				apiFetch.nonceMiddleware.nonce = nonce;
				return true;
			}
		} catch ( e ) {
			// Network trouble: the batch retry deals with that separately.
		}
		return false;
	}

	/* The login is gone: hold the run (the failure clock too), tell the user
	 * to log in again in another tab and press Resume, then carry on with a
	 * fresh nonce. The desktop app re-logged in by itself with stored
	 * credentials; a page cannot, so it asks. */
	let loginPauseReason = ''; // shown on the progress card (and so in the pop-out) while held
	function popOutWindow() {
		const pip = window.documentPictureInPicture;
		return ( pip && pip.window ) || null;
	}
	function setPopOutTitle( title ) {
		const win = popOutWindow();
		if ( ! win ) {
			return;
		}
		win.document.title = title;
		try {
			// The note sits at the top of the card: bring the top into view
			// (a scrolled window would keep the chart in place and hide it).
			win.scrollTo( 0, 0 );
			win.focus();
		} catch ( e ) {
			// Focus is a courtesy; the browser may decline it.
		}
	}
	async function pauseForLogin( reason ) {
		if ( runControl.stopped ) {
			return;
		}
		// Both upload streams hit the same wall within seconds; the hold is
		// one event, logged once — the second stream just waits with it. It
		// is not listed under Network errors: an ended login is not a network
		// fault, and the run bar and the progress card already say it.
		if ( ! ( runControl.paused && loginPauseReason ) ) {
			fpigLog( 1, 'run paused: ' + reason );
		}
		runControl.paused = true;
		loginPauseReason = reason;
		notifyProgress( true );
		netMonitor.since = 0;
		if ( runControl.onLoginPause ) {
			runControl.onLoginPause( reason );
		}
		// The pop-out may be the only thing in view: say it in its title bar
		// too, and ask for the window (a background page may not get it).
		setPopOutTitle( __( 'Login expired — press Resume' ) );
		await waitWhilePaused();
		netMonitor.since = 0;
		await refreshRestNonce();
	}
	function postUploadForm( form, { timeoutMs, onProgress } ) {
		return new Promise( ( resolve, reject ) => {
			const xhr = new XMLHttpRequest();
			const startedAt = performance.now();
			let sent = 0;
			let bodyBytes = 0;
			let bodySentMs = 0;
			let lastProgressAt = startedAt;
			let settled = false;
			const phase = () => bodySentMs
				? sprintf( __( 'waiting for the server (upload finished in %ds)' ), Math.round( bodySentMs / 1000 ) )
				: sprintf( __( 'sending the upload (%1$s of %2$s MB sent)' ), mb( sent ), mb( bodyBytes ) );
			const finish = ( fn, value ) => {
				if ( settled ) {
					return;
				}
				settled = true;
				clearTimeout( timer );
				clearInterval( stallTimer );
				fn( value );
			};
			const fail = ( error ) => {
				error.fpigPhase = phase();
				error.fpigBodySentMs = bodySentMs;
				finish( reject, error );
			};
			// Order matters: settle first, then abort, so onabort is a no-op.
			const timer = setTimeout( () => {
				fail( Object.assign(
					new Error( sprintf( __( 'timed out after %1$ds while %2$s' ), Math.round( timeoutMs / 1000 ), phase() ) ),
					{ name: 'AbortError' }
				) );
				xhr.abort();
			}, timeoutMs );
			const stallTimer = setInterval( () => {
				if ( ! bodySentMs && performance.now() - lastProgressAt > UPLOAD_STALL_MS ) {
					fail( {
						code: 'fpig_stalled',
						message: sprintf( __( 'upload stalled (no progress for %1$ds, %2$s of %3$s MB sent)' ), Math.round( UPLOAD_STALL_MS / 1000 ), mb( sent ), mb( bodyBytes ) ),
					} );
					xhr.abort();
				}
			}, 5000 );
			xhr.upload.onprogress = ( e ) => {
				sent = e.loaded;
				bodyBytes = e.total || bodyBytes;
				lastProgressAt = performance.now();
				onProgress && onProgress( e.loaded, e.total );
			};
			xhr.upload.onload = () => {
				bodySentMs = Math.max( 1, Math.round( performance.now() - startedAt ) );
				sent = bodyBytes || sent;
				onProgress && onProgress( bodyBytes, bodyBytes );
			};
			xhr.onerror = () => fail( { code: 'fetch_error', message: __( 'network error' ) } );
			xhr.onabort = () => fail( Object.assign( new Error( 'aborted' ), { name: 'AbortError' } ) );
			xhr.onload = async () => {
				let body = null;
				try {
					body = JSON.parse( xhr.responseText );
				} catch ( e ) {
					body = null;
				}
				if ( xhr.status >= 200 && xhr.status < 300 ) {
					if ( body && 'object' === typeof body ) {
						return finish( resolve, body );
					}
					return fail( { code: 'invalid_json', message: __( 'Malformed upload response.' ) } );
				}
				const status = ( body && body.data && body.data.status ) || xhr.status;
				if ( body && body.code ) {
					if ( 'rest_cookie_invalid_nonce' === body.code || ( 'rest_forbidden' === body.code && 401 === status ) ) {
						const renewed = await refreshRestNonce();
						if ( ! renewed ) {
							return fail( { code: 'fpig_login_expired', message: body.message || body.code, data: { status } } );
						}
					}
					return fail( { code: body.code, message: body.message || body.code, data: { status } } );
				}
				fail( { code: 'invalid_json', message: sprintf( __( 'HTTP %d with a non-JSON body' ), xhr.status ), data: { status } } );
			};
			xhr.open( 'POST', settings.uploadUrl, true );
			xhr.setRequestHeader( 'X-WP-Nonce', restNonce() );
			xhr.setRequestHeader( 'Accept', 'application/json' );
			xhr.withCredentials = true;
			try {
				xhr.send( form );
			} catch ( e ) {
				// send() itself can refuse: the route changed under the browser
				// (a VPN toggled, a network switch) or a staged file is no
				// longer readable. Same treatment as a dropped connection: the
				// network monitor retries it and decides when to give up.
				fail( { code: 'fetch_error', message: ( e && e.message ) || __( 'network error' ) } );
			}
		} );
	}
	/* Running ledger behind the masthead "NETWORK ERRORS n" badge (the
	 * desktop app shows the same count with a dropdown of the error lines),
	 * so a run that is quietly retrying is never mistaken for a hang. */
	const networkErrors = []; // { at, text }, newest last
	const NETWORK_ERROR_CAP = 200;
	let networkErrorTotal = 0;   // failed requests this run
	let networkRequestTotal = 0; // requests completed this run, good or bad ("13 / 27")
	/** Desktop parity: the counts and the log start fresh with each run. */
	function resetNetworkLedger() {
		networkErrors.length = 0;
		networkErrorTotal = 0;
		networkRequestTotal = 0;
		window.dispatchEvent( new CustomEvent( 'fpig-network-error' ) );
	}
	function recordNetworkError( text ) {
		networkErrorTotal++;
		networkErrors.push( { at: Date.now(), text } );
		if ( networkErrors.length > NETWORK_ERROR_CAP ) {
			networkErrors.splice( 0, networkErrors.length - NETWORK_ERROR_CAP );
		}
		window.dispatchEvent( new CustomEvent( 'fpig-network-error' ) );
	}
	const RETRY_BASE_MS = 5000; // wait before the first retry; doubles each time
	function retryDelayMs( attempt ) {
		// 5s, 10s, 20s … capped at 60s, ±25% jitter so parallel streams
		// don't hammer a struggling host in lockstep.
		const base = Math.min( 60000, RETRY_BASE_MS * Math.pow( 2, attempt - 1 ) );
		return Math.round( base * ( 0.75 + Math.random() * 0.5 ) );
	}
	/** Hold while the browser reports no connectivity; a run stop breaks out.
	 * navigator.onLine is only a hint — Chrome can leave it false on a working
	 * connection (VPNs, virtual adapters, after a DNS blip) — so the wait also
	 * probes the site every few seconds and ends as soon as it answers, and
	 * stops trusting the flag after a cap either way. */
	const OFFLINE_WAIT_MAX_MS = 60000;
	const OFFLINE_PROBE_EVERY_MS = 5000;
	async function siteReachable() {
		const controller = new AbortController();
		const timer = setTimeout( () => controller.abort(), 4000 );
		try {
			// Any HTTP answer at all (even a redirect or 4xx) means the
			// network path to the server is open.
			await fetch( window.location.href, { method: 'HEAD', cache: 'no-store', credentials: 'same-origin', signal: controller.signal } );
			return true;
		} catch ( e ) {
			return false;
		} finally {
			clearTimeout( timer );
		}
	}
	async function waitWhileOffline( onWait ) {
		let waited = false;
		const started = Date.now();
		let lastProbe = 0;
		while ( 'onLine' in navigator && ! navigator.onLine && ! runControl.stopped && Date.now() - started < OFFLINE_WAIT_MAX_MS ) {
			if ( ! waited ) {
				waited = true;
				onWait && onWait();
			}
			if ( Date.now() - lastProbe >= OFFLINE_PROBE_EVERY_MS ) {
				lastProbe = Date.now();
				if ( await siteReachable() ) {
					fpigLog( 2, 'offline wait ended: site reachable although navigator.onLine is false' );
					break;
				}
			}
			// Woken by the browser's online event or a stop; otherwise back
			// for the next probe.
			await waitUntil( () => navigator.onLine || runControl.stopped, Math.max( 250, Math.min( OFFLINE_PROBE_EVERY_MS, OFFLINE_WAIT_MAX_MS - ( Date.now() - started ) ) ) );
		}
		return waited;
	}
	/* Streams with a permanently failed chunk. The server writes chunks
	 * positionally and never checks completeness, so the client must never
	 * commit (send the item for) a stream with a hole: remaining chunks of
	 * such a stream are dropped and its item is failed before it is sent. */
	const failedStreams = new Set(); // fileId
	function failStreams( entries, reason ) {
		for ( const entry of entries ) {
			if ( 'chunk' === entry.kind ) {
				failedStreams.add( entry.fileId );
				uploadTrackers.delete( entry.fileId );
			} else {
				entry.fileIds.forEach( ( id ) => uploadTrackers.delete( id ) );
			}
		}
		fpigLog( 1, `streams failed: ${ entries.filter( ( e ) => 'chunk' === e.kind ).length } chunk(s) — ${ reason }` );
	}
	const inFlight = new Set(); // pending postBatch() promises
	/* Progress row feed (modelled on the desktop app's Process/Queue
	 * sparkline): sampled once a second while a run is active. */
	let procBusy = 0; // processFile() calls in progress
	const streamProgress = new Map(); // batch token -> { loaded, total, slot, done, doneAt }
	const STREAM_FADE_MS = 600; // a finished bar holds its slot this long while it fades
	/* A batch's bar stays in its slot, inactive, for the fade; only then is
	 * the slot free again. Without the hold the next batch took the slot at
	 * once and the bar snapped to 0% instead of fading out. */
	function finishStream( token ) {
		const entry = streamProgress.get( token );
		if ( ! entry || entry.done ) {
			return;
		}
		entry.done = true;
		entry.doneAt = performance.now();
		notifyProgress( true );
		setTimeout( () => {
			streamProgress.delete( token );
			notifyProgress( true );
		}, STREAM_FADE_MS + 50 );
	}
	const PROGRESS_SAMPLES = 50;
	const PROGRESS_CHART_MAX = 15; // desktop: chartRangeMax 15
	// q is the upload queue's fullness against the backpressure cap (bytes,
	// 2 × batch), scaled to the chart: the top of the chart means
	// processing is paused. Plotting the entry count clamped at 15 looked
	// "full" the whole run while processing kept bursting.
	const progressSamples = []; // { p: processing, q: queue fullness 0–15, qMB, qItems }
	// The progress row re-renders on its 1s sample tick and, throttled, on
	// every upload progress event, so the stream bars move with the bytes.
	let progressListener = null;
	let progressSamplerOwner = null;
	let lastProgressPaint = 0;
	function notifyProgress( force ) {
		const now = performance.now();
		if ( progressListener && ( force || now - lastProgressPaint > 200 ) ) {
			lastProgressPaint = now;
			progressListener();
		}
	}
	let uploadBusySince = 0;
	const inFlightStreams = new Map(); // fileId -> in-flight count
	const idleWaiters = [];
	let forceDrain = false;
	let pumpingUploads = false;

	function entryFileIds( entry ) {
		return 'chunk' === entry.kind ? [ entry.fileId ] : entry.fileIds;
	}
	function notifyIdle() {
		if ( ! wireQueue.length && ! inFlight.size ) {
			forceDrain = false;
			idleWaiters.splice( 0 ).forEach( ( resolve ) => resolve() );
		}
	}
	/** Resolves once nothing is queued or in flight. */
	function uploadsIdle() {
		return new Promise( ( resolve ) => {
			idleWaiters.push( resolve );
			notifyIdle();
		} );
	}

	/** Expand one processed file into ordered wire entries and queue them. */
	/* Per-file upload progress: every stream of an item maps to one tracker
	 * so chunk-only batches (a big video spans many) can report on the row. */
	const uploadTrackers = new Map(); // fileId -> { callbacks, total, done }
	/* A file the run stopped before sending is not a failure: its row reads
	 * "stopped", it is not counted as an error and it stays out of the
	 * Upload issues list. The marker rides on the error object. */
	function stoppedError( message ) {
		// A stop by the network monitor is a failure for every file it
		// leaves behind, carrying the monitor's reason; the user's Stop is not.
		if ( runControl.networkStopped ) {
			return new Error( ( runStats && runStats.stopReason ) || message );
		}
		const error = new Error( message );
		error.stopped = true;
		return error;
	}
	function queueForUpload( processed, callbacks ) {
		// A file that finished processing after Stop must not join the queue:
		// the pump will not drain it, and a non-empty queue would keep the
		// run from ever reaching its end (rows stuck at "Batched", no summary).
		if ( runControl.stopped ) {
			callbacks.onError( stoppedError( __( 'Stopped before upload.' ) ) );
			return;
		}
		const chunkSize = chunkBytes();
		const tracker = { callbacks, total: processed.parts.reduce( ( sum, p ) => sum + p.blob.size, 0 ), done: 0 };
		processed.parts.forEach( ( p ) => uploadTrackers.set( p.fileId, tracker ) );
		for ( const part of processed.parts ) {
			for ( let offset = 0; offset < part.blob.size; offset += chunkSize ) {
				wireQueue.push( {
					kind: 'chunk',
					fileId: part.fileId,
					offset,
					total: part.blob.size,
					blob: part.blob.slice( offset, offset + chunkSize ),
				} );
			}
		}
		wireQueue.push( { kind: 'item', item: processed.item, callbacks, fileIds: processed.parts.map( ( p ) => p.fileId ) } );
		maybeFlush( false );
	}

	/** Take a prefix of the wire queue that fits one batch POST.
	 *
	 * Cuts on a whole-file boundary: a file's parts end with its 'item'
	 * entry, and a batch that ends mid-file leaves the rest of that file
	 * for the next batch, which then overlaps an in-flight stream and has
	 * to wait for it — with ~40 files per batch that happened at nearly
	 * every boundary and serialized the two upload streams (the sandbox
	 * chart showed the queue pinned and one uploader busy). Only a file
	 * bigger than a whole batch is still split across batches. */
	function takeBatch() {
		const taken = [];
		let bytes = 0;
		let lastItemEnd = 0; // taken.length just after the last complete file
		while ( wireQueue.length ) {
			const entry = wireQueue[ 0 ];
			const entryBytes = 'chunk' === entry.kind ? entry.blob.size : 0;
			if ( taken.length && (
				bytes + entryBytes > dynamicBatchBytes() ||
				taken.length + 1 > effectiveBatchEntries()
			) ) {
				break;
			}
			taken.push( wireQueue.shift() );
			bytes += entryBytes;
			if ( 'item' === entry.kind ) {
				lastItemEnd = taken.length;
			}
		}
		// Limit hit mid-file with at least one whole file in hand: give the
		// partial tail back so the next batch starts clean.
		if ( wireQueue.length && lastItemEnd > 0 && lastItemEnd < taken.length ) {
			wireQueue.unshift( ...taken.splice( lastItemEnd ) );
		}
		return taken;
	}

	function batchIsFull() {
		let bytes = 0;
		let items = 0;
		for ( const entry of wireQueue ) {
			if ( 'chunk' === entry.kind ) {
				bytes += entry.blob.size;
			} else if ( 'item' === entry.kind ) {
				items++;
			}
		}
		if ( bytes >= dynamicBatchBytes() || wireQueue.length >= effectiveBatchEntries() ) {
			return true;
		}
		// Keep the lanes busy. A stream sitting idle while the queue waits to
		// fill a whole batch is throughput lost, and on HTTP/2 hosts, where
		// each stream has its own flow-control window, an idle lane is a
		// window nobody is using. When a lane is free and at least one whole
		// file is queued with a quarter batch of bytes behind it, it goes now;
		// the batch grows back toward the full budget whenever every lane is
		// already busy.
		if ( uploadStreams() <= STREAMS_HTTP1 || ! slowLaneNow() ) {
			return false; // standard, the test itself, or a fast lane: full batches, fewer boots
		}
		const laneMin = Math.max( 2 * 1048576, Math.floor( dynamicBatchBytes() / 4 ) );
		return inFlight.size < uploadStreams() && items > 0 && bytes >= laneMin;
	}

	function maybeFlush( force ) {
		if ( force ) {
			forceDrain = true;
		}
		pumpUploads();
	}

	async function pumpUploads() {
		if ( pumpingUploads ) {
			return;
		}
		pumpingUploads = true;
		try {
			while ( wireQueue.length && ( forceDrain || batchIsFull() ) && inFlight.size < uploadStreams() ) {
				await waitWhilePaused();
				await maybePauseInterval();
				if ( runControl.stopped ) {
					return;
				}
				let entries = takeBatch();
				if ( ! entries.length ) {
					return;
				}
				// The queue just shrank: let backpressured processing go on.
				wakeRunWaiters();
				// Never commit a stream with a hole: drop chunks of failed
				// streams, fail their items here instead of sending them.
				if ( failedStreams.size ) {
					entries = entries.filter( ( entry ) => {
						if ( 'chunk' === entry.kind ) {
							return ! failedStreams.has( entry.fileId );
						}
						if ( entry.fileIds.some( ( id ) => failedStreams.has( id ) ) ) {
							entry.callbacks.onError( new Error( __( 'An earlier part of this file failed to upload.' ) ) );
							return false;
						}
						return true;
					} );
					if ( ! entries.length ) {
						continue;
					}
				}
				const ids = entries.flatMap( entryFileIds );
				if ( ids.some( ( id ) => inFlightStreams.has( id ) ) ) {
					// Overlaps a stream still uploading: put it back and wait
					// for any in-flight POST before re-checking.
					wireQueue.unshift( ...entries );
					if ( ! inFlight.size ) {
						return;
					}
					await Promise.race( inFlight );
					continue;
				}
				ids.forEach( ( id ) => inFlightStreams.set( id, ( inFlightStreams.get( id ) || 0 ) + 1 ) );
				if ( 0 === inFlight.size ) {
					uploadBusySince = performance.now();
				}
				const startedAt = performance.now();
				const companyAtStart = inFlight.size + 1; // this batch and those already crossing
				const post = postBatch( entries, startedAt, companyAtStart ).finally( () => {
					inFlight.delete( post );
					if ( 0 === inFlight.size && runStats ) {
						runStats.uploadBusyMs += performance.now() - uploadBusySince;
					}
					ids.forEach( ( id ) => {
						const left = ( inFlightStreams.get( id ) || 1 ) - 1;
						if ( left > 0 ) {
							inFlightStreams.set( id, left );
						} else {
							inFlightStreams.delete( id );
						}
					} );
					notifyIdle();
					pumpUploads();
				} );
				inFlight.add( post );
			}
		} finally {
			pumpingUploads = false;
			notifyIdle();
		}
	}

	async function postBatch( entries, startedAt, companyAtStart = 1 ) {
		const streamToken = {}; // this POST's entry in the progress row
		// Lowest slot with no live batch: a batch keeps its bar for its whole
		// life, so the second bar never jumps left when the first finishes.
		const usedSlots = new Set( [ ...streamProgress.values() ].filter( ( e ) => ! e.done ).map( ( e ) => e.slot ) );
		let streamSlot = 0;
		while ( usedSlots.has( streamSlot ) ) {
			streamSlot++;
		}
		try {
			const form = new FormData();
			const wire = [];
			const itemEntries = [];

			// Pack every chunk payload into concatenated buffer fields; each
			// chunk entry carries its buffer name + byte range descriptor.
			let bufferIndex = 0;
			let bufferParts = [];
			let bufferBytes = 0;
			const sealBuffer = () => {
				if ( bufferParts.length ) {
					form.append( 'b' + bufferIndex, new Blob( bufferParts ), 'b' + bufferIndex );
					bufferIndex++;
					bufferParts = [];
					bufferBytes = 0;
				}
			};

			for ( const entry of entries ) {
				const slot = ( 'chunk' === entry.kind ? 'c' : 'i' ) + nextSlot++;
				if ( 'chunk' === entry.kind ) {
					if ( bufferBytes + entry.blob.size > maxBufferBytes ) {
						sealBuffer();
					}
					wire.push( {
						kind: 'chunk',
						slot,
						fileId: entry.fileId,
						offset: entry.offset,
						total: entry.total,
						buffer: 'b' + bufferIndex,
						start: bufferBytes,
						size: entry.blob.size,
					} );
					bufferParts.push( entry.blob );
					bufferBytes += entry.blob.size;
				} else {
					wire.push( { kind: 'item', slot, ...entry.item } );
					itemEntries.push( { slot, entry } );
					entry.callbacks.onSent( sprintf( __( 'uploading (batch of %d entries)' ), entries.length ) );
				}
			}
			sealBuffer();

			const batchBytes = wire.reduce( ( sum, e ) => sum + ( e.size || 0 ), 0 );
			runSentBytes += batchBytes;
			const batchStart = startedAt || performance.now();
			let doneLine = '';
			const trackerBytes = new Map(); // tracker -> its bytes in this POST
			for ( const entry of entries ) {
				const tracker = 'chunk' === entry.kind ? uploadTrackers.get( entry.fileId ) : null;
				if ( tracker ) {
					trackerBytes.set( tracker, ( trackerBytes.get( tracker ) || 0 ) + entry.blob.size );
				}
			}
			let lastProgressNotify = 0;
			streamProgress.set( streamToken, { id: streamToken, loaded: 0, total: batchBytes, slot: streamSlot, done: false, doneAt: 0 } );
			const onUploadProgress = ( loaded, total ) => {
				const entry = streamProgress.get( streamToken );
				if ( entry && ! entry.done ) {
					entry.loaded = loaded;
					entry.total = total || batchBytes;
				}
				notifyProgress( false );
				const now = performance.now();
				if ( loaded < total && now - lastProgressNotify < 250 ) {
					return;
				}
				lastProgressNotify = now;
				const fraction = total ? Math.min( 1, loaded / total ) : 0;
				for ( const [ tracker, bytes ] of trackerBytes ) {
					const sentSoFar = tracker.done + fraction * bytes;
					const pct = tracker.total ? Math.min( 99, Math.floor( 100 * sentSoFar / tracker.total ) ) : 0;
					tracker.callbacks.onSent( sprintf( __( 'uploading %1$d%% · %2$s of %3$s MB' ), pct, mb( sentSoFar ), mb( tracker.total ) ) );
				}
			};
			fpigLog( 3, `batch post: entries=${ wire.length } items=${ itemEntries.length } bytes=${ batchBytes }` );

			const manifest = { session: sessionId, entries: wire };
			const notifyItems = ( fn ) => itemEntries.forEach( ( { entry } ) => fn( entry.callbacks ) );

			/* One attempt per POST. The server keeps no per-batch state, so a
			 * failed batch is never re-sent as-is: after the network monitor's
			 * wait its entries go back to the head of the queue and the
			 * dispatcher re-cuts them into fresh batches (new slots). A
			 * timeout or stall while still SENDING also halves the working
			 * batch size first (the hunt). */
			let response = null;
			{
				const attempt = 1;
				form.append( 'batch', JSON.stringify( manifest ) );
				const attemptStart = performance.now();
				try {
					// Fixed per-request timeout; a stalled body is abandoned sooner inside.
					response = await postUploadForm( form, { timeoutMs: REQUEST_TIMEOUT_MS, onProgress: onUploadProgress } );
					if ( ! response || ! Array.isArray( response.results ) ) {
						throw { code: 'invalid_json', message: __( 'Malformed upload response.' ) };
					}
					noteRequestSuccess();
					for ( const [ tracker, bytes ] of trackerBytes ) {
						tracker.done += bytes;
					}
				} catch ( error ) {
					response = null;
					const verdict = classifyBatchFailure( error );
					const elapsed = Math.round( performance.now() - attemptStart );
					if ( error && error.fpigPhase && 'AbortError' !== error.name && 'fpig_stalled' !== error.code ) {
						fpigLog( 3, `batch failure phase: ${ error.fpigPhase }` );
					}
					if ( verdict.loginExpired && ! runControl.stopped ) {
						// An ended login is not a network fault: it counts as a
						// request but not a failure, and it is not listed under
						// Network errors (the run bar and the card say it). Hold
						// until the user has logged in and pressed Resume, then
						// re-cut these entries from the head of the queue — the
						// server rejected the batch before touching it.
						networkRequestTotal++;
						notifyItems( ( cb ) => cb.onRetry( verdict.reason ) );
						await pauseForLogin( verdict.reason );
						if ( runControl.stopped ) {
							notifyItems( ( cb ) => cb.onError( stoppedError( __( 'Stopped before retry.' ) ) ) );
							failStreams( entries, verdict.reason );
							return;
						}
						// Not counted as a retry: an ended login is not a network
						// error, and the card's sentence would call it one.
						wireQueue.unshift( ...entries );
						return;
					}
					const failing = verdict.retry ? noteRequestFailure() : null;
					const failingSec = failing ? Math.round( failing.failingMs / 1000 ) : 0;
					const windowSec = Math.round( netWindowMs() / 1000 );
					// Hunt for a size the link can carry. A timeout or stall
					// while still SENDING means the server never saw this batch,
					// so it is safe to halve the working size and re-cut these
					// entries into smaller batches (fresh slots) instead of
					// pushing the same big body into the same problem again.
					// After the body is sent the same-batch retry stays: the
					// server may have processed it and replays by slot.
					// Refused for size (413, or PHP dropped the file field): halve
					// the packed buffer and the batch and re-cut, down to a floor;
					// at the floor the entries fail with the server's reason.
					if ( verdict.shrink && ! runControl.stopped ) {
						if ( maxBufferBytes > MIN_BUFFER_BYTES ) {
							maxBufferBytes = Math.max( MIN_BUFFER_BYTES, Math.floor( maxBufferBytes / 2 ) );
							adaptiveBatchBytes = Math.max( 2 * 1048576, Math.floor( dynamicBatchBytes() / 2 ) );
							wireSpeedEma = 0;
							if ( runStats ) {
								runStats.retries++;
							}
							fpigLog( 1, `batch re-cut: ${ verdict.reason } — packed buffer halved to ${ mb( maxBufferBytes ) } MB, batch to ${ mb( adaptiveBatchBytes ) } MB, ${ entries.length } entries re-queued` );
							recordNetworkError( sprintf( __( '%1$s — retrying in smaller batches (%2$s MB buffers)' ), verdict.reason, mb( maxBufferBytes ) ) );
							notifyItems( ( cb ) => cb.onRetry( sprintf( __( 'server refused the batch size — retrying in smaller batches (%s MB)' ), mb( maxBufferBytes ) ) ) );
							wireQueue.unshift( ...entries );
							return;
						}
						verdict.retry = false; // as small as it goes: the server's reason stands
					}
					const sendingTimeout = error && ! error.fpigBodySentMs && ( 'AbortError' === error.name || 'fpig_stalled' === error.code );
					if ( sendingTimeout && verdict.retry && ! failing.fatal && ! runControl.stopped && batchTargetSec() && entries.length > 1 && dynamicBatchBytes() > 2 * 1048576 ) {
						adaptiveBatchBytes = Math.max( 2 * 1048576, Math.floor( dynamicBatchBytes() / 2 ) );
						wireSpeedEma = 0; // measure afresh from the next batch that lands
						if ( runStats ) {
							runStats.retries++;
						}
						fpigLog( 1, `batch re-cut: ${ verdict.reason } while sending ${ mb( batchBytes ) } MB; batch size halved to ${ mb( adaptiveBatchBytes ) } MB, ${ entries.length } entries re-queued` );
						// A stall while sending is a failed request like any other: list
						// it under Network errors so the pill's count matches the card's.
						recordNetworkError( sprintf( __( '%1$s — retrying in smaller batches (%2$s MB)' ), verdict.short || verdict.reason, mb( adaptiveBatchBytes ) ) );
						notifyItems( ( cb ) => cb.onRetry( sprintf( __( 'upload timed out — retrying in smaller batches (%s MB)' ), mb( adaptiveBatchBytes ) ) ) );
						wireQueue.unshift( ...entries );
						return; // the dispatcher re-cuts from the head of the queue
					}
					if ( ! verdict.retry || failing.fatal || runControl.stopped ) {
						fpigLog( 1, `batch failed: ${ verdict.reason } (attempt ${ attempt }, entries=${ wire.length }, ms=${ elapsed })${ failing && failing.fatal ? ` — upload network error: failing for ${ failingSec }s of ${ windowSec }s without a successful request, run stopped` : '' }` );
						let message;
						if ( failing && failing.fatal ) {
							message = sprintf( __( 'Upload network error: %1$s — requests have failed for %2$ds without a successful upload (limit %3$ds).' ), verdict.reason, failingSec, windowSec );
							recordNetworkError( message + ' ' + __( 'Run stopped.' ) );
						} else if ( verdict.retry ) {
							message = sprintf( __( 'Stopped: %s' ), verdict.reason );
						} else {
							message = error instanceof Error ? error.message : ( error && error.message ) || __( 'Batch upload failed.' );
						}
						notifyItems( ( cb ) => cb.onError( new Error( message ) ) );
						failStreams( entries, verdict.reason );
						if ( verdict.stop && ! runControl.stopped ) {
							// Out of disk on the server: every further batch would
							// fail the same way.
							recordNetworkError( message + ' ' + __( 'Run stopped.' ) );
							stopRunForNetwork( message );
						}
						if ( failing && failing.fatal ) {
							stopRunForNetwork( message );
						}
						return;
					}
					if ( runStats ) {
						runStats.retries++;
					}
					// Never sleep past the window: the next attempt decides.
					const delay = Math.min( retryDelayMs( netFailureStreak() ), Math.max( 1000, netWindowMs() - failing.failingMs ) );
					fpigLog( 1, `batch failed: ${ verdict.reason } (entries=${ wire.length }, ms=${ elapsed }); re-queued, next attempt in ${ delay }ms, failing for ${ failingSec }s of ${ windowSec }s` );
					// The pill already says "Network errors", so the line is the
					// time, the kind and the retry: "HTTP 503 — retrying",
					// "timed out — retrying". The full sentence with the phase,
					// the bytes and the failing window goes to the row and the log.
					recordNetworkError( sprintf( __( '%s — retrying' ), verdict.short || verdict.reason ) );
					notifyItems( ( cb ) => cb.onRetry( sprintf(
						__( '%1$s — retrying in %2$ds (failing for %3$ds of %4$ds)' ),
						verdict.reason, Math.round( delay / 1000 ), failingSec, windowSec
					) ) );
					await waitWhileOffline( () => notifyItems( ( cb ) => cb.onRetry( __( 'offline — waiting for the connection to return' ) ) ) );
					await sleep( delay );
					await waitWhilePaused();
					if ( runControl.stopped ) {
						// The user's Stop leaves these files "stopped"; a stop by
						// the network monitor means this request failed for the
						// whole window, and that is a failure with its reason.
						notifyItems( ( cb ) => cb.onError( stoppedError( __( 'Stopped before retry.' ) ) ) );
						failStreams( entries, 'stopped' );
						return;
					}
					notifyItems( ( cb ) => cb.onRetry( __( 'retrying upload' ) ) );
					wireQueue.unshift( ...entries );
					return; // re-cut and re-sent from the head of the queue
				}
			}

			if ( response ) {
				const bySlot = {};
				for ( const result of response.results ) {
					bySlot[ result.slot ] = result;
				}
				for ( const { slot, entry } of itemEntries ) {
					const result = bySlot[ slot ];
					entry.fileIds.forEach( ( id ) => uploadTrackers.delete( id ) );
					if ( ! result ) {
						entry.callbacks.onError( new Error( __( 'No result returned for this file.' ) ) );
					} else if ( result.error ) {
						entry.callbacks.onError( new Error( result.message || result.code ) );
					} else {
						entry.callbacks.onDone( result );
					}
				}
				// A failed chunk poisons its stream: surface it on the item
				// when that item was in this batch, otherwise on the console.
				for ( const result of response.results ) {
					if ( result.error ) {
						fpigLog( 1, `entry error slot=${ result.slot } code=${ result.code } msg=${ result.message }` );
						const chunk = wire.find( ( w ) => w.slot === result.slot && 'chunk' === w.kind );
						if ( chunk ) {
							failedStreams.add( chunk.fileId );
							console.error( 'fpig chunk error:', result.code, result.message );
						}
					}
				}
				// Desktop-style metrics: MB/s and IOPS are computed on SERVER
				// time (entries written per server second), so they read the
				// host's speed with the network taken out.
				const totalMs = Math.round( performance.now() - batchStart );
				// serverMs is the upload handler alone (entry to exit); wpMs the
				// WordPress boot before it. Both come out of the wire figure;
				// only the handler counts as server time.
				const serverMs = Number( response.serverMs ) || 0;
				const wpMs = Number( response.wpMs ) || 0;
				const serverSec = Math.max( 0.001, serverMs / 1000 );
				const wireMs = Math.max( 1, totalMs - serverMs - wpMs );
				noteBatchWire( batchBytes, wireMs );
				noteServerShare( serverMs, totalMs );
				// // inFlight still holds this batch
				noteBatchLanes();
				doneLine = `batch done: entries=${ wire.length } items=${ itemEntries.length } size=${ ( batchBytes / 1048576 ).toFixed( 2 ) }MB total=${ ( totalMs / 1000 ).toFixed( 2 ) }s server=${ ( serverMs / 1000 ).toFixed( 2 ) }s (${ ( batchBytes / 1048576 / serverSec ).toFixed( 1 ) }MB/s) IOPS=${ ( wire.length / serverSec ).toFixed( 0 ) } wp=${ ( wpMs / 1000 ).toFixed( 2 ) }s`
					+ ( batchTargetSec() ? ` wire=${ ( batchBytes / 1048576 / ( wireMs / 1000 ) ).toFixed( 1 ) }MB/s next=${ ( dynamicBatchBytes() / 1048576 ).toFixed( 1 ) }MB` : '' );
			}

			// The lane stays busy (this batch's promise is still in flight)
			// through the throttle wait, so its bar stays up too: fading it
			// before the wait made a 24 MB batch that occupies a 0.5 MB/s link
			// for ~48s vanish in the few seconds its bytes took to leave the
			// browser. The bar holds at 100% for the wait — the card's amber
			// "holding" state says why — and fades only once the wait is done.
			// Throttle waits are logged on the same line, but only when a
			// throttle is enabled, so the plain line stays as it was.
			const waits = await applyThrottles( batchBytes, itemEntries.length );
			finishStream( streamToken );
			if ( doneLine ) {
				const sec = ( ms ) => ( ms / 1000 ).toFixed( 2 ) + 's';
				fpigLog( 2, doneLine + ( waits.enabled ? ` fileWait=${ sec( waits.fileWaitMs ) } ioWait=${ sec( waits.ioWaitMs ) }` : '' ) );
			}
		} catch ( error ) {
			fpigLog( 1, `batch dispatch error: ${ ( error && error.message ) || error }` );
		} finally {
			finishStream( streamToken );
		}
	}

	function flushBatch() {
		maybeFlush( true );
	}

	/* ------------------------------------------------------------------ *
	 * Streaming queue: vips work is serialized by the worker; uploads
	 * overlap with processing up to a small concurrency cap.
	 * ------------------------------------------------------------------ */

	// Keep enough files in flight to saturate the vips worker pool while
	// uploads overlap with processing.
	const maxConcurrent = () => poolBase() + 2;
	let active = 0;
	const pending = [];

	/* Run control: START moves staged files into this queue; PAUSE gates job
	 * starts and batch POSTs; STOP drops everything not yet in flight. */
	const runControl = { paused: false, stopped: false, networkStopped: false, onIdle: null, onNetworkStop: null };

	/* Per-run stats for the completion summary (desktop "Upload Complete"
	 * popup): average savings per category and discarded companion counts. */
	let runStats = null;
	/* The coffee line (free build): under the summary of a completed run of
	 * COFFEE_MIN_FILES or more, when the server says it is due (not
	 * dismissed, not shown this week). Reporting "shown" makes the week
	 * start; "No thanks" ends it for good. */
	const COFFEE_MIN_FILES = 20;
	function coffeeDue( stats ) {
		if ( ! settings.coffee || ! settings.coffee.show || stats.stopReason || stats.files < COFFEE_MIN_FILES ) {
			return false;
		}
		settings.coffee.show = false; // once per page load at most
		apiFetch( { path: '/fpig/v1/coffee', method: 'POST', data: { action: 'shown' } } ).catch( () => {} );
		return true;
	}
	function dismissCoffee() {
		settings.coffee.show = false;
		apiFetch( { path: '/fpig/v1/coffee', method: 'POST', data: { action: 'dismiss' } } ).catch( () => {} );
	}
	function newRunStats() {
		const bucket = () => ( { in: 0, out: 0, count: 0, discarded: 0 } );
		return {
			startedAt: Date.now(),
			protocol: '',   // wire protocol the batches went over (h2/h3/http/1.1), from the first batch
			serverSizes: ! clientSideSupported || vipsEngineDown, // Browser processing off, or an engine that cannot start here: WordPress made the sizes
			engineDown: vipsEngineDown, // the engine could not start on this device (the summary says which it was)
			total: 0,       // entries queued in this run (Start can add more)
			files: 0,
			replaced: 0,
			errors: 0,
			retries: 0,
			stopReason: '', // set when the network monitor stopped the run
			procMs: 0,      // summed browser processing time (wall, per file)
			procCount: 0,
			uploadBusyMs: 0, // wall time with at least one batch POST in flight
			poolPeak: 0,
			mainIn: 0,
			mainOut: 0,
			mainCount: 0,
			comp: { webp: bucket(), avif: bucket(), webpThumb: bucket(), avifThumb: bucket() },
		};
	}

	function waitWhilePaused() {
		return waitUntil( () => ! runControl.paused || runControl.stopped );
	}

	/**
	 * Backpressure: when uploads can't keep up with vips (slow network,
	 * throttled host), hold image processing instead of piling every
	 * processed payload into memory. Processing resumes as batches drain.
	 */
	function queuedChunkBytes() {
		let bytes = 0;
		for ( const entry of wireQueue ) {
			if ( 'chunk' === entry.kind ) {
				bytes += entry.blob.size;
			}
		}
		return bytes;
	}

	async function waitForQueueSpace( onProgress ) {
		const cap = () => effectiveBatchBytes() * 2;
		let waited = false;
		while ( ! runControl.stopped && queuedChunkBytes() >= cap() ) {
			if ( ! waited ) {
				waited = true;
				fpigLog( 3, `backpressure: processing paused, queued=${ queuedChunkBytes() } bytes` );
				if ( onProgress ) {
					onProgress( __( 'waiting for uploads to catch up' ) );
				}
			}
			// Woken when the pump takes a batch off the queue (or the run stops).
			await waitUntil( () => runControl.stopped || queuedChunkBytes() < cap() );
		}
	}

	function stopRun() {
		runControl.stopped = true;
		runControl.paused = false;
		wakeRunWaiters();
		pending.length = 0;
		// The batch still being assembled joins the queue so its rows are
		// settled with the rest, instead of sitting at "Batched" for ever.
		flushBatch();
		dropQueued();
		notifyIdle();
	}

	/* Unposted wire entries are dropped; their item rows report stopped. */
	function dropQueued() {
		for ( const entry of wireQueue ) {
			if ( 'item' === entry.kind ) {
				entry.callbacks.onError( stoppedError( __( 'Stopped before upload.' ) ) );
			}
		}
		wireQueue.length = 0;
	}

	function pump() {
		while ( active < maxConcurrent() && pending.length ) {
			const job = pending.shift();
			active++;
			job().finally( () => {
				active--;
				if ( ! active && ! pending.length ) {
					// Queue drained: ship whatever the batch holds.
					flushBatch();
					uploadsIdle().then( () => {
						if ( runControl.stopped && wireQueue.length ) {
							dropQueued();
						}
						if ( ! active && ! pending.length && ! wireQueue.length ) {
							runControl.stopped = false;
			runControl.networkStopped = false;
							schedulePoolDrain();
							if ( runControl.onIdle ) {
								runControl.onIdle();
							}
						}
					} );
				}
				pump();
			} );
		}
	}

	function enqueueJob( job ) {
		pending.push( job );
		pump();
	}

	/* ------------------------------------------------------------------ *
	 * UI
	 * ------------------------------------------------------------------ */

	let nextRowId = 1;

	/* A folder picker is a file input with webkitdirectory; every desktop
	 * browser has it, phones and tablets mostly do not. */
	const CAN_PICK_FOLDER = ( () => {
		try {
			return 'webkitdirectory' in document.createElement( 'input' );
		} catch ( e ) {
			return false;
		}
	} )();

	/** Open the browser's folder chooser and hand every file under the picked folder to `onFiles`. */
	function pickFolder( onFiles ) {
		const input = document.createElement( 'input' );
		input.type = 'file';
		input.multiple = true;
		input.webkitdirectory = true;
		input.className = 'fpig-folder-input';
		input.style.display = 'none';
		const done = () => input.remove();
		input.addEventListener( 'change', () => {
			onFiles( Array.from( input.files || [] ) );
			done();
		} );
		input.addEventListener( 'cancel', done );
		document.body.appendChild( input ); // Safari opens the chooser only for an input in the document
		input.click();
	}

	/** Collect image files from a drop, walking dropped folders recursively. */
	async function filesFromDataTransfer( dataTransfer ) {
		const items = Array.from( ( dataTransfer && dataTransfer.items ) || [] );
		const entries = items
			.map( ( item ) => ( item.webkitGetAsEntry ? item.webkitGetAsEntry() : null ) )
			.filter( Boolean );

		if ( ! entries.length ) {
			return Array.from( ( dataTransfer && dataTransfer.files ) || [] ).filter( ( f ) => ! f.name.startsWith( '.' ) );
		}

		const out = [];
		const walk = async ( entry ) => {
			if ( entry.isFile ) {
				const file = await new Promise( ( res, rej ) => entry.file( res, rej ) ).catch( () => null );
				if ( file && ! file.name.startsWith( '.' ) ) {
					out.push( file );
				}
			} else if ( entry.isDirectory ) {
				const reader = entry.createReader();
				let batch;
				do {
					batch = await new Promise( ( res, rej ) => reader.readEntries( res, rej ) ).catch( () => [] );
					for ( const child of batch ) {
						await walk( child );
					}
				} while ( batch.length );
			}
		};
		for ( const entry of entries ) {
			await walk( entry );
		}
		return out;
	}

	const GRAVITIES = [
		[ 'north-west', __( 'Top left' ) ],
		[ 'north', __( 'Top' ) ],
		[ 'north-east', __( 'Top right' ) ],
		[ 'west', __( 'Left' ) ],
		[ 'centre', __( 'Center' ) ],
		[ 'east', __( 'Right' ) ],
		[ 'south-west', __( 'Bottom left' ) ],
		[ 'south', __( 'Bottom' ) ],
		[ 'south-east', __( 'Bottom right' ) ],
	];

	/* Accordion open state shared by every settings panel: Start collapses
	 * them all (window 'fpig-collapse-panels') so the run overlay sits on a
	 * tidy, closed settings block. */
	function usePanelOpen() {
		const [ open, setOpen ] = useState( false );
		useEffect( () => {
			const close = () => setOpen( false );
			window.addEventListener( 'fpig-collapse-panels', close );
			return () => window.removeEventListener( 'fpig-collapse-panels', close );
		}, [] );
		return [ open, setOpen ];
	}


	/**
	 * Number field with range enforcement. Typing is left alone (a partial
	 * or out-of-range value stays on screen while it is being typed), and
	 * in-range values commit as they are typed; on blur or Enter the value
	 * is clamped to [min, max] (an empty field becomes min) and written
	 * back into the field, so what the run uses is always what is shown.
	 */
	function parseNumber( raw, step ) {
		if ( step && step < 1 ) {
			// Decimal field: keep the step's precision (0.1 → one place).
			const places = Math.max( 0, Math.ceil( -Math.log10( step ) ) );
			const parsed = parseFloat( raw );
			return isNaN( parsed ) ? NaN : parseFloat( parsed.toFixed( places ) );
		}
		return parseInt( raw, 10 );
	}

	function clampNumber( raw, min, max, step ) {
		const parsed = parseNumber( raw, step );
		if ( isNaN( parsed ) ) {
			return min;
		}
		return Math.min( max, Math.max( min, parsed ) );
	}

	function NumberInput( { value, min, max, step, width, disabled, onCommit } ) {
		const shown = null == value ? '' : String( value );
		const [ text, setText ] = useState( shown );
		useEffect( () => {
			setText( shown );
		}, [ shown ] );
		const commit = () => {
			const clamped = clampNumber( text, min, max, step );
			setText( String( clamped ) );
			if ( clamped !== value ) {
				onCommit( clamped );
			}
		};
		return h( 'input', {
			type: 'number',
			min,
			max,
			step: step || 1,
			value: text,
			disabled,
			style: { width },
			onChange: ( e ) => {
				const raw = e.target.value;
				setText( raw );
				const parsed = parseNumber( raw, step );
				if ( ! isNaN( parsed ) && parsed >= min && parsed <= max && parsed !== value ) {
					onCommit( parsed );
				}
			},
			onBlur: commit,
			onKeyDown: ( e ) => {
				if ( 'Enter' === e.key ) {
					commit();
				}
			},
		} );
	}

	/* wp.components (the block editor's library): compact 32px controls with
	 * 13px text, so fields sit level with their labels instead of towering
	 * over them. NumberField wraps NumberControl with the same range rule as
	 * NumberInput: type freely, in-range values commit as typed, blur/Enter
	 * clamps and rewrites. */
	const WPC = wp.components || {};
	const NumberControl = WPC.NumberControl || WPC.__experimentalNumberControl;
	const { ToggleControl, SelectControl, Modal } = WPC;
	/* Every action button wears the desktop Me Up look (.fpig-btn-meup) at the
	 * library's compact size; the tertiary variant (text-only controls such as
	 * Cancel, the row ×, Pop out) stays as the library draws it. */
	const WPButton = WPC.Button;
	function Button( props ) {
		if ( 'tertiary' === props.variant ) {
			return h( WPButton, props );
		}
		const cls = ( props.className || '' ).split( ' ' ).includes( 'fpig-btn-meup' ) ? props.className : 'fpig-btn-meup' + ( props.className ? ' ' + props.className : '' );
		return h( WPButton, { ...props, className: cls, size: props.size || 'compact' } );
	}

	/* Shared vocabulary for the settings panels, built on wp.components (the
	 * block editor's library): a row is label | controls | help; numbers are
	 * compact 32px fields with a unit beside them; switches are toggles. */
	const { CheckboxControl, RadioControl, TextControl, FormFileUpload } = WPC;

	function SettingRow( { label, help, children } ) {
		return h( 'div', { className: 'fpig-adv-row' },
			h( 'span', { className: 'fpig-adv-label' }, label ),
			h( 'span', { className: 'fpig-adv-controls' }, children ),
			help && h( 'span', { className: 'fpig-adv-help' }, help )
		);
	}

	function NumField( { value, min, max, step, unit, prefix, width, disabled, onCommit } ) {
		return h( 'span', { className: 'fpig-adv-field' },
			prefix && h( 'span', { className: 'fpig-adv-unit' }, prefix ),
			h( NumberField, { value, min, max, step, width: width || '96px', disabled, onCommit } ),
			unit && h( 'span', { className: 'fpig-adv-unit' }, unit )
		);
	}

	/* The PRO badge: in the Free build every Pro feature stays in place,
	 * disabled, with this beside it, so what Pro adds is visible where it
	 * would be used rather than hidden. Pro never renders it. */
	function ProBadge() {
		return h( 'span', { className: 'fpig-pro-badge', title: __( 'Flying Pigs Pro' ) }, 'PRO' );
	}

	function Toggle( { label, checked, disabled, onChange, help } ) {
		if ( ! ToggleControl ) {
			return h( 'label', null, h( 'input', { type: 'checkbox', checked: !! checked, disabled, onChange: ( e ) => onChange( e.target.checked ) } ), ' ', label );
		}
		return h( ToggleControl, { label, help, checked: !! checked, disabled, __nextHasNoMarginBottom: true, onChange } );
	}

	/* Current | File | Custom as a segmented control (the library's
	 * ToggleGroupControl), falling back to radios where it is missing. */
	const ToggleGroup = WPC.ToggleGroupControl || WPC.__experimentalToggleGroupControl;
	const ToggleGroupOption = WPC.ToggleGroupControlOption || WPC.__experimentalToggleGroupControlOption;
	const DATE_MODES = [ [ 'current', __( 'Current' ) ], [ 'file', __( 'File' ) ], [ 'custom', __( 'Custom' ) ] ];
	function ModeGroup( { name, value, disabled, onChange } ) {
		if ( ! ToggleGroup || ! ToggleGroupOption ) {
			return h( 'span', { className: 'fpig-mode-radios' }, DATE_MODES.map( ( [ mode, label ] ) =>
				h( 'label', { key: mode },
					h( 'input', { type: 'radio', name, checked: value === mode, disabled, onChange: () => onChange( mode ) } ), ' ', label ) ) );
		}
		return h( 'div', { className: 'fpig-mode-group' + ( disabled ? ' is-disabled' : '' ) },
			h( ToggleGroup, {
				value,
				isBlock: false,
				size: 'compact',
				hideLabelFromVision: true,
				label: name,
				__nextHasNoMarginBottom: true,
				__next40pxDefaultSize: false,
				onChange: ( v ) => { if ( ! disabled && v ) onChange( v ); },
			}, DATE_MODES.map( ( [ mode, label ] ) => h( ToggleGroupOption, { key: mode, value: mode, label } ) ) )
		);
	}

	function Chevron( { open } ) {
		return h( 'svg', { width: 24, height: 24, viewBox: '0 0 24 24', className: 'fpig-chevron' + ( open ? ' is-open' : '' ), 'aria-hidden': true },
			h( 'path', { d: 'M10.6 6L9.4 7l4.6 5-4.6 5 1.2 1 5.4-6z', fill: 'currentColor' } ) );
	}

	function PanelHead( { open, onToggle, title, stateLabel, stateTone, pro } ) {
		return h( 'button', { type: 'button', className: 'fpig-panel-head' + ( open ? ' is-open' : '' ), 'aria-expanded': open, onClick: onToggle },
			h( 'span', { className: 'fpig-panel-title' }, title, pro && h( ProBadge ) ),
			stateLabel && h( 'span', { className: 'fpig-panel-state' + ( stateTone ? ' is-' + stateTone : '' ) }, stateLabel ),
			h( Chevron, { open } )
		);
	}

	function Panel( { title, stateLabel, stateTone, pro, children } ) {
		const [ open, setOpen ] = usePanelOpen();
		return h( 'div', { className: 'fpig-panel' },
			h( PanelHead, { open, onToggle: () => setOpen( ! open ), title, stateLabel, stateTone, pro } ),
			open && h( 'div', { className: 'fpig-panel-body' }, children )
		);
	}

	/* Settings save automatically: every change is queued here, and a sweep
	 * every 30 seconds POSTs whatever changed (one request for all groups).
	 * A run start flushes immediately so the run uses what's on screen. */
	const settingsQueue = new Map(); // groupKey -> { data, apply, onError }
	const settingsSeq = new Map();   // groupKey -> latest edit sequence, so a slow save response never clobbers a newer edit
	async function flushSettings() {
		if ( ! settingsQueue.size ) {
			return;
		}
		const payload = {};
		const entries = [ ...settingsQueue.values() ];
		for ( const [ key, entry ] of settingsQueue ) {
			payload[ key ] = entry.data;
		}
		settingsQueue.clear();
		try {
			const saved = await apiFetch( { path: '/fpig/v1/settings', method: 'POST', data: payload } );
			entries.forEach( ( entry ) => entry.apply( saved ) );
		} catch ( error ) {
			entries.forEach( ( entry ) => entry.onError( error ) );
			fpigLog( 1, 'settings autosave failed: ' + ( ( error && error.message ) || error ) );
		}
	}
	setInterval( flushSettings, 30000 );
	// A change lands within two seconds of the last click, so a reload right
	// after unticking every size keeps the choice (it used to wait for the
	// 30-second sweep and lose it). The sweep stays as the backstop.
	let settingsFlushTimer = 0;
	function scheduleSettingsFlush() {
		clearTimeout( settingsFlushTimer );
		settingsFlushTimer = setTimeout( flushSettings, 1500 );
	}
	// Leaving the page: whatever is still queued goes out in a keepalive
	// request the browser finishes after the page is gone.
	window.addEventListener( 'pagehide', () => {
		if ( ! settingsQueue.size ) {
			return;
		}
		const payload = {};
		for ( const [ key, entry ] of settingsQueue ) {
			payload[ key ] = entry.data;
		}
		settingsQueue.clear();
		try {
			fetch( settings.uploadUrl.replace( /upload(?=[?#]|$)/, 'settings' ), {
				method: 'POST',
				keepalive: true,
				credentials: 'same-origin',
				headers: { 'Content-Type': 'application/json', 'X-WP-Nonce': settings.restNonce },
				body: JSON.stringify( payload ),
			} );
		} catch ( e ) {
			// nothing to do on the way out
		}
	} );

	function useSettingsSaver( groupKey, applySaved ) {
		const [ status, setStatus ] = useState( '' );
		const save = ( form ) => {
			// Stamp this edit. A save's response (which echoes the values as of
			// when it was SENT) must not overwrite the live form if a newer edit
			// has happened since — otherwise a slow round-trip snaps a field the
			// user just changed back to its earlier value (the resize W/H reset).
			const seq = ( settingsSeq.get( groupKey ) || 0 ) + 1;
			settingsSeq.set( groupKey, seq );
			// Silent on success; only a failed save surfaces a message.
			settingsQueue.set( groupKey, {
				data: form,
				apply: ( saved ) => {
					if ( settingsSeq.get( groupKey ) === seq ) {
						applySaved( saved );
					}
					setStatus( '' );
				},
				onError: ( error ) => setStatus( ( error && error.message ) || __( 'Could not save settings.' ) ),
			} );
			scheduleSettingsFlush();
		};
		return [ status, save ];
	}

	function NumberField( { value, min, max, step, width, disabled, onCommit } ) {
		const shown = null == value ? '' : String( value );
		const [ text, setText ] = useState( shown );
		useEffect( () => {
			setText( shown );
		}, [ shown ] );
		const commit = () => {
			const clamped = clampNumber( text, min, max, step );
			setText( String( clamped ) );
			if ( clamped !== value ) {
				onCommit( clamped );
			}
		};
		if ( ! NumberControl ) {
			return h( NumberInput, { value, min, max, step, width, disabled, onCommit } );
		}
		return h( NumberControl, {
			value: text,
			min,
			max,
			step: step || 1,
			disabled,
			size: 'compact',
			spinControls: 'native',
			style: { width },
			__next40pxDefaultSize: false,
			onChange: ( raw ) => {
				setText( null == raw ? '' : String( raw ) );
				const parsed = parseNumber( raw, step );
				if ( ! isNaN( parsed ) && parsed >= min && parsed <= max && parsed !== value ) {
					onCommit( parsed );
				}
			},
			onBlur: commit,
			onKeyDown: ( e ) => {
				if ( 'Enter' === e.key ) {
					commit();
				}
			},
		} );
	}

	function AdvancedPanel() {
		const [ form, setForm ] = useState( { ...advancedConfig } );
		const [ serverTail, setServerTail ] = useState( null );
		const [ logStatus, setLogStatus ] = useState( '' );
		// Reset all settings to their factory defaults. Two-click confirm (no
		// modal), then the server clears the settings options and the page
		// reloads so every panel re-reads the defaults. The Pro license stays.
		const [ resetArmed, setResetArmed ] = useState( false );
		const resetToDefaults = async () => {
			if ( ! resetArmed ) {
				setResetArmed( true );
				setTimeout( () => setResetArmed( false ), 4000 );
				return;
			}
			setResetArmed( false );
			try {
				// Drop any pending debounced save first: otherwise the pagehide
				// keepalive flush would re-write the old settings (e.g. a stale
				// link reading) back over the reset as the page reloads.
				clearTimeout( settingsFlushTimer );
				settingsQueue.clear();
				await apiFetch( { path: '/fpig/v1/settings/reset', method: 'POST' } );
				// Skip the one-shot auto link check on the reloaded page so the
				// reset leaves the link reading cleared, not re-measured.
				try {
					sessionStorage.setItem( 'fpig-reset', '1' );
				} catch ( e ) { /* storage unavailable */ }
				window.location.reload();
			} catch ( error ) {
				setLogStatus( ( error && error.message ) || __( 'Could not reset settings.' ) );
			}
		};
		const canManage = !! settings.canManageSettings;
		const [ status, save ] = useSettingsSaver( 'advanced', ( saved ) => {
			advancedConfig = saved.advanced;
			setForm( { ...saved.advanced } );
		} );
		const set = ( key, value ) => setForm( ( prev ) => {
			const next = { ...prev, [ key ]: value };
			save( next );
			return next;
		} );

		const LOG_LEVELS = [ { value: 0, label: __( 'Off' ) }, { value: 1, label: __( 'Errors' ) }, { value: 2, label: __( 'Info' ) }, { value: 3, label: __( 'Verbose' ) } ];
		const levelSelect = ( key, label ) => h( SelectControl, {
			label,
			value: String( form[ key ] || 0 ),
			options: LOG_LEVELS.map( ( o ) => ( { value: String( o.value ), label: o.label } ) ),
			disabled: ! canManage,
			size: 'compact',
			__nextHasNoMarginBottom: true,
			__next40pxDefaultSize: false,
			onChange: ( v ) => set( key, parseInt( v, 10 ) || 0 ),
		} );

		/* Save the browser log to the Downloads folder (Chrome's download
		 * bubble has "Show in folder") so it can be attached to a support
		 * ticket. A web page cannot open Finder or Explorer itself. */
		const downloadClientLog = () => {
			if ( ! clientLog.length ) {
				setLogStatus( __( 'The browser log is empty; set Browser log level above Off.' ) );
				return;
			}
			const name = 'fpig-browser-' + new Date().toISOString().slice( 0, 10 ) + '.log';
			const blob = new Blob( [ clientLog.join( '\n' ) + '\n' ], { type: 'text/plain' } );
			const url = URL.createObjectURL( blob );
			const a = document.createElement( 'a' );
			a.href = url;
			a.download = name;
			a.click();
			setTimeout( () => URL.revokeObjectURL( url ), 5000 );
			setLogStatus( sprintf( __( 'Saved %s to your Downloads folder — use "Show in folder" on the download to attach it to a ticket.' ), name ) );
		};

		const viewServerLog = async () => {
			setLogStatus( __( 'Loading…' ) );
			try {
				const tail = await apiFetch( { path: '/fpig/v1/logs?lines=200' } );
				setServerTail( tail.lines.length ? tail.lines.join( '\n' ) : __( '(server log is empty)' ) );
				setLogStatus( tail.file || '' );
			} catch ( error ) {
				setLogStatus( ( error && error.message ) || __( 'Could not read the server log.' ) );
			}
		};

		const clearServerLogs = async () => {
			try {
				const result = await apiFetch( { path: '/fpig/v1/logs/clear', method: 'POST' } );
				setServerTail( null );
				setLogStatus( sprintf( __( 'Deleted %d log file(s).' ), result.deleted ) );
			} catch ( error ) {
				setLogStatus( ( error && error.message ) || __( 'Could not clear server logs.' ) );
			}
		};

		// One settings row: label | control(s) | help.
		const row = ( label, controls, help ) => h( 'div', { className: 'fpig-adv-row' },
			h( 'span', { className: 'fpig-adv-label' }, label ),
			h( 'span', { className: 'fpig-adv-controls' }, controls ),
			help && h( 'span', { className: 'fpig-adv-help' }, help )
		);
		const num = ( key, min, max, opts = {} ) => h( 'span', { key, className: 'fpig-adv-field' },
			h( NumberField, { value: form[ key ], min, max, step: opts.step, width: opts.width || '96px', disabled: ! canManage, onCommit: ( v ) => set( key, v ) } ),
			opts.unit && h( 'span', { className: 'fpig-adv-unit' }, opts.unit )
		);
		const btn = ( label, onClick, extra = {} ) => h( Button, { variant: 'secondary', size: 'compact', onClick, ...extra }, label );

		return h( Panel, { title: __( 'Advanced' ), stateLabel: __( 'throttling & batch limits' ) },
			! canManage && h( 'p', { className: 'fpig-note-warn' }, __( 'Only administrators can change these settings.' ) ),
			h( 'div', { className: 'fpig-adv' },
				row( __( 'Upload timeout' ), num( 'uploadTimeoutSec', 30, 3600, { unit: __( 'sec' ) } ), __( 'failed requests without a successful upload before the run stops' ) ),
				row( __( 'Server IO limit' ), num( 'maxRateMBps', 0, 1000, { unit: __( 'MB/s' ), step: 0.1 } ), __( '0 = unlimited' ) ),
				row( __( 'Files per second' ), num( 'maxFilesPerSec', 0, 1000 ), __( '0 = unlimited' ) ),
				row( __( 'Pause uploads' ),
					[
						h( ToggleControl, { key: 't', checked: !! form.pauseEnabled, disabled: ! canManage, __nextHasNoMarginBottom: true, onChange: ( v ) => set( 'pauseEnabled', v ) } ),
						h( 'span', { key: 'a', className: 'fpig-adv-unit' }, __( 'every' ) ),
						num( 'pauseEverySec', 5, 3600, { unit: __( 'sec for' ) } ),
						num( 'pauseForSec', 1, 600, { unit: __( 'sec' ) } ),
					],
					__( 'protects hosts that cap CPU; the interval starts once the current uploads finish' ) ),
				row( __( 'Batch size limit' ), num( 'batchBytesMB', 2, 25, { unit: __( 'MB' ) } ), __( '2–25; the first batch of a run is half this' ) ),
				row( __( 'Image workers' ), num( 'imageWorkers', 0, 6 ), __( '0 = auto; each worker can hold up to 1GB of memory during a run' ) ),
				'undefined' === typeof FPIG_PRO_BUILD && row( h( 'span', null, __( 'Link check' ), h( ProBadge ) ), // pro-stub
					h( Button, { variant: 'secondary', size: 'compact', className: 'fpig-linkcheck-btn', disabled: true }, __( 'Check my link' ) ), // pro-stub
					__( 'Times your line and one stream to this host, so a run\'s first batch is already the right size and turbo boost knows how many lanes fill your line. A Flying Pigs Pro feature: Free uploads on one lane and makes no call outside this site.' ) ), // pro-stub
				'undefined' === typeof FPIG_PRO_BUILD && row( h( 'span', null, __( 'Upload lanes (turbo boost)' ), h( ProBadge ) ), // pro-stub
					h( SelectControl, { className: 'fpig-adv-lanes', value: '1', options: [ { value: '1', label: '1' } ], size: 'compact', __nextHasNoMarginBottom: true, __next40pxDefaultSize: false, disabled: true, onChange: () => {} } ),
					__( 'Free uploads on a single lane. Turbo boost — Auto, or up to six parallel lanes, five to six times faster on hosts that throttle each connection — is a Flying Pigs Pro feature.' ) ), // pro-stub
				row( __( 'Browser processing' ),
					h( Toggle, { className: 'fpig-adv-clientside', checked: false !== form.clientSide, disabled: ! canManage, onChange: ( v ) => { set( 'clientSide', v ); setClientSideSwitch( !! v ); } } ),
					__( 'off = upload the originals and let WordPress make the sizes on the server, the way its own uploader does; for timing comparisons. Takes effect on the next run.' ) ),
				row( __( 'Pop-out progress' ),
					h( Toggle, { checked: false !== form.autoPopOut, disabled: ! canManage, onChange: ( v ) => set( 'autoPopOut', v ) } ),
					PIP_SUPPORTED
						? __( 'open the always-on-top progress window when a run starts; it keeps the run at full speed while you work elsewhere' )
						: __( 'this browser cannot open the window; it works in Chrome, Edge, Brave and Firefox' ) )
			),
			h( 'hr' ),
			h( 'div', { className: 'fpig-adv-logs' },
				levelSelect( 'clientLogLevel', __( 'Browser log level' ) ),
				levelSelect( 'serverLogLevel', __( 'Server debug logging' ) )
			),
			h( 'div', { className: 'fpig-adv-buttons' },
				btn( __( 'Download browser log' ), downloadClientLog ),
				btn( __( 'Clear browser log' ), () => { clientLog.length = 0; setLogStatus( __( 'Browser log cleared.' ) ); } ),
				canManage && btn( __( 'View server log' ), viewServerLog ),
				canManage && btn( __( 'Reset server logs' ), clearServerLogs, { isDestructive: true } ),
			),
			canManage && h( 'div', { className: 'fpig-adv-buttons', style: { margin: '12px 0 0' } },
				btn( resetArmed ? __( 'Click again to confirm — clears all settings' ) : __( 'Reset all settings to defaults' ), resetToDefaults, { isDestructive: true } ),
				resetArmed && h( 'span', { className: 'fpig-adv-help' }, __( 'Restores every default; your Pro license is kept.' ) )
			),
			logStatus && h( 'p', { className: 'fpig-adv-help', style: { margin: '8px 0 0' } }, logStatus ),
			serverTail !== null && h( 'pre', { style: { maxHeight: '220px', overflow: 'auto', background: '#f6f7f7', border: '1px solid #dcdcde', padding: '8px', fontSize: '11px' } }, serverTail ),
			status && h( 'p', { style: { color: '#64767F' } }, status )
		);
	}

	/** "Media" accordion: desktop MEDIA-tab options as multi-column blocks;
	 * each block hides its detail controls until its toggle is on. */
	function ProcessingSection( { onSaved } ) {
		const [ form, setForm ] = useState( { ...mediaConfig } );
		const canManage = !! settings.canManageSettings;
		const [ status, save ] = useSettingsSaver( 'media', ( saved ) => {
			mediaConfig = saved.media;
			setForm( { ...saved.media } );
			onSaved();
		} );
		const set = ( key, value ) => setForm( ( prev ) => {
			const next = { ...prev, [ key ]: value };
			// Optimistic: the staged-thumbnail gallery previews rotation from
			// the in-memory config, so it must move with the toggle, not the
			// (debounced) save round trip.
			mediaConfig = next;
			window.dispatchEvent( new Event( 'fpig-media-config' ) );
			save( next );
			return next;
		} );

		const off = ! engineReady(); // optimizing is engine work; JPG quality is not (the server honours it)
		const tog = ( key, label, help ) => h( Toggle, { label, help, checked: form[ key ], disabled: ! canManage || off, onChange: ( v ) => set( key, v ) } );
		const num = ( key, prefix, min, max, unit ) => h( NumField, { value: form[ key ], min, max, prefix, unit, width: '84px', disabled: ! canManage || ( off && 'jpgQuality' !== key ), onCommit: ( v ) => set( key, v ) } );

		const pngMode = form.pngToJpgAll ? 'all' : 'opaque';

		return h( Fragment, null,
			h( 'div', { className: 'fpig-optblock' },
				h( 'p', { className: 'fpig-subhead' }, __( 'Optimize Original Image' ) ),
				off && h( 'p', { className: 'fpig-hint fpig-engine-off' }, engineOffNote() + ' ' + __( 'Optimizing needs it: the original uploads as it is.' ) ),
				tog( 'optimizeOriginal', __( 'Optimize original image' ) ),
				!! form.optimizeOriginal && tog( 'autoRotate', __( 'Auto rotate' ) ),
				!! form.optimizeOriginal && tog( 'removeMetadata', __( 'Remove metadata' ) ),
				'undefined' === typeof FPIG_PRO_BUILD && !! form.optimizeOriginal && h( Toggle, { label: h( 'span', null, __( 'Resize image' ), h( ProBadge ) ), checked: false, disabled: true, onChange: () => {} } ),
				'undefined' === typeof FPIG_PRO_BUILD && !! form.optimizeOriginal && h( 'p', { className: 'fpig-hint fpig-resize-pro' }, __( 'Resizing the original before upload is a Flying Pigs Pro feature. Free optimizes it at its own dimensions.' ) ),
				status && h( 'p', { className: 'fpig-note-error' }, status )
			),
			// The IPTC "Data Mining" rights statement, written by the engine into
			// every file it makes (the original when optimized, sizes, companions).
			h( 'div', { className: 'fpig-optblock' },
				h( 'p', { className: 'fpig-subhead' }, __( 'AI Data Mining' ) ),
				off && h( 'p', { className: 'fpig-hint fpig-engine-off' }, engineOffNote() + ' ' + __( 'The statement needs it: files land without one.' ) ),
				h( 'select', { className: 'fpig-data-mining', value: form.dataMining || '', disabled: ! canManage || off, onChange: ( e ) => set( 'dataMining', e.target.value ) },
					h( 'option', { value: '' }, __( 'No statement' ) ),
					h( 'option', { value: 'prohibited-except-search' }, __( 'No AI training, allow search indexing' ) ),
					h( 'option', { value: 'prohibited' }, __( 'No AI training, no search indexing' ) ),
					h( 'option', { value: 'allowed' }, __( 'Allow AI training' ) )
				),
				h( 'p', { className: 'fpig-hint' }, __( 'The IPTC "Data Mining" rights statement, written into every file the browser makes: the original when it is optimized, every size, every WebP and AVIF. A statement, not a lock: it binds the crawlers that read it.' ) )
			),
			// JPG quality always (it governs the sizes, as in the desktop app);
			// the PNG options belong to optimizing and go with Optimize.
			h( 'div', { className: 'fpig-optblock' },
				h( 'p', { className: 'fpig-subhead' }, __( 'Quality' ) ),
				h( 'div', { className: 'fpig-adv-controls fpig-optblock-fields' },
					num( 'jpgQuality', __( 'JPG' ), 1, 100 ),
					!! form.optimizeOriginal && h( 'span', { style: { visibility: form.pngLossless ? 'hidden' : 'visible' } }, num( 'pngQuality', __( 'PNG' ), 1, 100 ) )
				),
				!! form.optimizeOriginal && tog( 'pngLossless', __( 'Lossless PNG' ) ),
				!! form.optimizeOriginal && h( 'p', { className: 'fpig-hint' }, form.pngLossless ? __( 'PNG keeps full colour.' ) : __( 'PNG is palette-quantised at the PNG quality; much smaller.' ) )
			),
			// Conversion belongs to optimizing (the desktop fades it out with
			// Optimize off). The card stays put so the grid never re-flows; its
			// toggle just disables, with a hint, while Optimize is off.
			h( 'div', { className: 'fpig-optblock' },
				h( 'p', { className: 'fpig-subhead' }, __( 'PNG → JPG' ) ),
				h( Toggle, { label: __( 'Convert PNG to JPG' ), checked: !! form.pngToJpg, disabled: ! canManage || ! form.optimizeOriginal || off, onChange: ( v ) => set( 'pngToJpg', v ) } ),
				!! form.optimizeOriginal && !! form.pngToJpg && ( RadioControl
					? h( 'fieldset', { disabled: ! canManage || off, className: 'fpig-radio' },
						h( RadioControl, {
							selected: pngMode,
							options: [ { label: __( 'Non transparent only' ), value: 'opaque' }, { label: __( 'All' ), value: 'all' } ],
							onChange: ( v ) => set( 'pngToJpgAll', 'all' === v ),
						} ) )
					: null ),
				!! form.optimizeOriginal && !! form.pngToJpg && !! form.pngToJpgAll && h( 'div', { className: 'fpig-adv-controls fpig-optblock-fields' },
					h( 'input', { type: 'color', value: form.pngBackground || '#ffffff', disabled: ! canManage || off, className: 'fpig-color', onChange: ( e ) => set( 'pngBackground', e.target.value ) } ),
					h( 'span', { className: 'fpig-adv-help' }, __( 'Background colour for transparent areas' ) )
				),
				! form.optimizeOriginal && h( 'p', { className: 'fpig-hint' }, __( 'Turns on with Optimize original image.' ) )
			)
		);
	}

	function FormatsSection( { onSaved } ) {
		const [ form, setForm ] = useState( { ...formatsConfig } );
		const canManage = !! settings.canManageSettings;
		const [ status, save ] = useSettingsSaver( 'formats', ( saved ) => {
			formatsConfig = saved.formats;
			setForm( { ...saved.formats } );
			onSaved();
		} );
		const set = ( key, value ) => setForm( ( prev ) => {
			const next = { ...prev, [ key ]: value };
			// Optimistic: other panels read the live formats config (Delivery
			// shows its state from WebP-only), so update it and fire the same
			// settings-changed event the Media block uses — App re-renders every
			// panel, so Delivery tracks the toggle now, not after a reload.
			formatsConfig = next;
			window.dispatchEvent( new Event( 'fpig-media-config' ) );
			save( next );
			return next;
		} );

		const tog = ( key, label ) => h( Toggle, { label, checked: form[ key ], disabled: ! canManage, onChange: ( v ) => set( key, v ) } );
		const num = ( key, prefix, min, max ) => h( NumField, { value: form[ key ], min, max, prefix, width: '84px', disabled: ! canManage, onCommit: ( v ) => set( key, v ) } );

		return h( Fragment, null,
			h( 'div', { className: 'fpig-optblock' },
				h( 'p', { className: 'fpig-subhead' }, __( 'WebP companions' ) ),
				tog( 'addWebp', __( 'Add WebP' ) ),
				!! form.addWebp && h( 'div', { className: 'fpig-adv-controls fpig-optblock-fields' },
					num( 'webpQuality', __( 'Quality' ), 1, 100 ),
					h( NumField, { value: form.webpEffort, min: 0, max: 6, prefix: __( 'Effort' ), width: '84px', disabled: ! canManage || ! engineReady(), onCommit: ( v ) => set( 'webpEffort', v ) } )
				),
				'undefined' === typeof FPIG_PRO_BUILD && !! form.addWebp && tog( 'discardWebpLarger', __( 'Discard WebP larger than the original' ) ),
				'undefined' === typeof FPIG_PRO_BUILD && !! form.addWebp && h( Toggle, { label: h( 'span', null, __( 'WebP Only' ), h( ProBadge ) ), checked: false, disabled: true, onChange: () => {} } ),
				'undefined' === typeof FPIG_PRO_BUILD && !! form.addWebp && h( 'p', { className: 'fpig-hint fpig-webponly-pro' }, __( 'Storing only the WebP, with no JPEG or PNG kept alongside, is a Flying Pigs Pro feature. Free keeps the original and adds the WebP beside it.' ) ),
				status && h( 'p', { className: 'fpig-note-error' }, status )
			),
			h( 'div', { className: 'fpig-optblock' },
				h( 'p', { className: 'fpig-subhead' }, __( 'AVIF companions' ) ),
				tog( 'addAvif', __( 'Add AVIF' ) ),
				!! form.addAvif && h( 'div', { className: 'fpig-adv-controls fpig-optblock-fields' },
					num( 'avifQuality', __( 'Quality' ), 1, 100 ),
					h( NumField, { value: form.avifEffort, min: 0, max: 9, prefix: __( 'Effort' ), width: '84px', disabled: ! canManage || ! engineReady(), onCommit: ( v ) => set( 'avifEffort', v ) } )
				),
				!! form.addAvif && tog( 'discardAvifLarger', __( 'Discard AVIF larger than the original' ) ),
			)
		);
	}

	function MediaGroupPanel() {
		// Bumped by sections after a save so the header state label refreshes.
		const [ , setTick ] = useState( 0 );
		const onSaved = () => setTick( ( t ) => t + 1 );
		const canManage = !! settings.canManageSettings;
		// What will actually run: optimizing and PNG→JPG are engine work, so
		// they drop out of the head in fallback mode (the toggles stay saved).
		let webpLabel = formatsConfig.addWebp && 'WebP';
		const stateLabel = [
			engineReady() && mediaConfig.optimizeOriginal && __( 'optimize' ),
			engineReady() && mediaConfig.optimizeOriginal && mediaConfig.pngToJpg && __( 'PNG→JPG' ),
			engineReady() && !! mediaConfig.dataMining && ( 'allowed' === mediaConfig.dataMining ? __( 'AI training allowed' ) : __( 'no AI training' ) ),
			webpLabel,
			formatsConfig.addAvif && 'AVIF',
		].filter( Boolean ).join( ' · ' ) || __( 'off' );

		return h( Panel, { title: __( 'Media' ), stateLabel },
			! canManage && h( 'p', { className: 'fpig-note-warn' }, __( 'Only administrators can change these settings.' ) ),
			h( 'div', { className: 'fpig-cols' },
				h( ProcessingSection, { onSaved } ),
				h( FormatsSection, { onSaved } )
			),
			h( 'p', { className: 'fpig-adv-help', style: { margin: '10px 0 0' } },
				__( 'WebP/AVIF are generated in the browser for the original and every size: companions sit beside each file (file.jpg.webp), or replace it when WebP only is on.' ) )
		);
	}

	/** Sizes: which registered sizes to make, and which get WebP/AVIF (Pro). Free shows the table but makes every registered size. */
	function SizesPanel() {
		const [ disabled, setDisabled ] = useState( [ ...disabledSizes ] );
		const canManage = !! settings.canManageSettings; // the Base column: which sizes are made (Free too)
		const canManageFormats = !! settings.canManageSettings; // the WebP/AVIF columns: which sizes get a companion (Free too)
		const [ status, save ] = useSettingsSaver( 'disabledSizes', ( saved ) => {
			disabledSizes = saved.disabledSizes;
			setDisabled( [ ...saved.disabledSizes ] );
		} );

		const sizes = Object.entries( settings.allImageSizes || {} );
		// Per-size WebP/AVIF choice: a column per format that is on, saved as
		// skip lists in the formats settings; the original always gets one.
		const [ skips, setSkips ] = useState( { webp: [ ...( formatsConfig.webpSkipSizes || [] ) ], avif: [ ...( formatsConfig.avifSkipSizes || [] ) ] } );
		const [ , saveFormats ] = useSettingsSaver( 'formats', ( saved ) => {
			formatsConfig = saved.formats;
			setSkips( { webp: [ ...( saved.formats.webpSkipSizes || [] ) ], avif: [ ...( saved.formats.avifSkipSizes || [] ) ] } );
		} );
		const formatCols = [ 'webp', 'avif' ]; // always shown; greyed while the format is off in Media
		const toggleSkipAll = ( format ) => setSkips( ( prev ) => {
			// All ticked → untick every size for this format; anything else → tick all.
			const list = prev[ format ].length ? [] : sizes.map( ( [ name ] ) => name );
			const next = { ...prev, [ format ]: list };
			saveFormats( { ...formatsConfig, webpSkipSizes: next.webp, avifSkipSizes: next.avif } );
			return next;
		} );
		const toggleSkip = ( format, name ) => setSkips( ( prev ) => {
			const list = prev[ format ].includes( name ) ? prev[ format ].filter( ( n ) => n !== name ) : [ ...prev[ format ], name ];
			const next = { ...prev, [ format ]: list };
			saveFormats( { ...formatsConfig, webpSkipSizes: next.webp, avifSkipSizes: next.avif } );
			return next;
		} );
		// The Settings → Media sizes, marked with the WP logo like the desktop
		// app; everything else was registered by a theme or plugin.
		const WP_CORE_SIZES = [ 'thumbnail', 'medium', 'medium_large', 'large' ];
		const toggle = ( name ) => setDisabled( ( prev ) => {
			const next = prev.includes( name ) ? prev.filter( ( n ) => n !== name ) : [ ...prev, name ];
			save( next );
			return next;
		} );
		const allEnabled = 0 === disabled.length;
		const someEnabled = disabled.length < sizes.length;
		const toggleAll = () => setDisabled( () => {
			const next = allEnabled ? sizes.map( ( [ name ] ) => name ) : [];
			save( next );
			return next;
		} );
		const check = ( props ) => CheckboxControl
			? h( CheckboxControl, { __nextHasNoMarginBottom: true, ...props } )
			: h( 'input', { type: 'checkbox', checked: props.checked, disabled: props.disabled, onChange: () => props.onChange( ! props.checked ) } );

		// The head counts per format: how many sizes are made as a base file,
		// and how many get a WebP or AVIF (none while that format is off in
		// Media). The columns are independent: a size off in Base but ticked
		// for WebP or AVIF is still made, in that format alone, and every WebP
		// and AVIF is cut from the base pixels. In WebP-only there are no base
		// files at all (0 base). Without the engine the server makes the sizes,
		// so a size off in Base gets nothing: its boxes then follow Base.
		let webpOnly = false;
		const independent = webpOnly || engineReady();
		const made = sizes.filter( ( [ name ] ) => ! disabled.includes( name ) );
		const baseCount = webpOnly ? 0 : made.length;
		const fmtCount = ( format ) => formatsConfig[ 'webp' === format ? 'addWebp' : 'addAvif' ]
			? ( independent ? sizes : made ).filter( ( [ name ] ) => ! skips[ format ].includes( name ) ).length
			: 0;
		const counts = [ [ baseCount, __( 'base' ) ], [ fmtCount( 'webp' ), 'WebP' ], [ fmtCount( 'avif' ), 'AVIF' ] ];

		return h( Panel, {
			title: __( 'Sizes' ),
			stateLabel: counts.map( ( [ n, label ] ) => n + '/' + sizes.length + ' ' + label ).join( ' · ' ),
		},
			h( 'p', { className: 'fpig-adv-help', style: { margin: '0 0 10px' } },
				sprintf( __( 'You currently have %d media sizes registered. Select the sizes you want to generate.' ), sizes.length ),
				! webpOnly && independent && ' ' + __( 'A size ticked for WebP or AVIF but not in Base is made in that format alone.' ) ),
			h( 'table', { className: 'fpig-sizes' },
				h( 'thead', null, h( 'tr', null,
					h( 'th', { className: 'fpig-sizes-col' }, check( {
						checked: ! webpOnly && allEnabled,
						indeterminate: ! webpOnly && ! allEnabled && someEnabled,
						disabled: ! canManage || webpOnly,
						'aria-label': allEnabled ? __( 'Disable all sizes' ) : __( 'Enable all sizes' ),
						onChange: toggleAll,
					} ), h( 'span', { className: 'fpig-sizes-colhead' }, __( 'Base' ) ) ),
					...formatCols.map( ( format ) => h( 'th', { key: format, className: 'fpig-sizes-col fpig-sizes-fmt' },
						check( {
							checked: 0 === skips[ format ].length,
							indeterminate: skips[ format ].length > 0 && skips[ format ].length < sizes.length,
							disabled: ! canManageFormats,
							'aria-label': sprintf( __( '%s for all sizes' ), 'webp' === format ? 'WebP' : 'AVIF' ),
							onChange: () => toggleSkipAll( format ),
						} ),
						h( 'span', { className: 'fpig-sizes-colhead' }, 'webp' === format ? 'WebP' : 'AVIF' ) ) ),
					h( 'th', null, __( 'Name' ) ),
					h( 'th', null, __( 'Width' ) ), h( 'th', null, __( 'Height' ) ), h( 'th', null, __( 'Crop' ) )
				) ),
				h( 'tbody', null, sizes.map( ( [ name, size ] ) =>
					h( 'tr', { key: name },
						h( 'td', { className: 'fpig-sizes-col' }, check( { checked: ! webpOnly && ! disabled.includes( name ), disabled: ! canManage || webpOnly, 'aria-label': name, onChange: () => toggle( name ) } ) ),
						...formatCols.map( ( format ) => h( 'td', { key: format, className: 'fpig-sizes-col fpig-sizes-fmt' }, check( {
							// Independent of Base; only without the engine (server-made sizes) does a
							// size off in Base get no WebP/AVIF, and its boxes then follow Base.
							checked: ( independent || ! disabled.includes( name ) ) && ! skips[ format ].includes( name ),
							disabled: ! canManageFormats || ( ! independent && disabled.includes( name ) ), // otherwise open to choose, whether or not the format is on in Media yet
							'aria-label': sprintf( __( '%1$s for %2$s' ), 'webp' === format ? 'WebP' : 'AVIF', name ),
							onChange: () => toggleSkip( format, name ),
						} ) ) ),
						h( 'td', { className: 'fpig-sizes-name' },
							name,
							WP_CORE_SIZES.includes( name ) && h( 'span', {
								className: 'dashicons dashicons-wordpress',
								'aria-label': __( 'WordPress core size' ),
							} )
						),
						h( 'td', null, String( size.width ?? 0 ) ),
						h( 'td', null, String( size.height ?? 0 ) ),
						h( 'td', null, size.crop ? __( 'Yes' ) : __( 'No' ) )
					)
				) )
			),
			status && h( 'p', { className: 'fpig-adv-help' }, status )
		);
	}

	let nextStagedId = 1;

	/* Delivery. Flying Pigs writes the sidecar next-gen files (photo.jpg.webp)
	 * but the browser only gets them if something serves them. This panel says
	 * who is already handling delivery, or sets it up itself: it asks the server
	 * to test which method works — a standard Accept-based .htaccess rewrite, or
	 * a <picture> tag on the page — and turns on the one that does. */
	function DeliveryPanel() {
		const [ delivery, setDelivery ] = useState( settings.delivery || { by: '', candidates: [], self: false, method: '', apache: false } );
		const [ busy, setBusy ] = useState( false );
		const [ err, setErr ] = useState( '' );
		const canManage = !! settings.canManageSettings;
		const by = delivery.by || '';
		const candidates = delivery.candidates || [];
		const self = !! delivery.self;
		const method = delivery.method || '';
		// In WebP-only mode the attachment is already WebP and served directly.
		// An AVIF companion beside it is still a sidecar (photo.webp.avif) that
		// nothing serves until delivery is set up — both methods handle a WebP
		// base — so "not needed" holds only while Add AVIF is off.
		let webpOnly = false;
		let webpOnlyAvif = false;
		const webpOnlyServed = webpOnly && ! webpOnlyAvif; // nothing left to deliver
		const stateLabel = by ? __( 'handled by ' ) + by
			: self ? __( 'set up by Flying Pigs' )
			: webpOnlyServed ? __( 'not needed — WebP-only' )
			: candidates.length ? __( 'check your plugins' )
			: __( 'not set up' );
		// Nothing is serving the next-gen files (no plugin handling it, and the
		// pig hasn't set it up) — the collapsed card says so in red: visitors are
		// still getting the JPEG/PNG (or, on WebP-only with AVIF, the WebP). In
		// plain WebP-only mode the upload is already WebP and served directly, so
		// the missing delivery layer is not a problem.
		const stateTone = ( ! by && ! self && ! webpOnlyServed ) ? 'alert' : null;

		const apply = async ( action ) => {
			setBusy( true );
			setErr( '' );
			try {
				const next = await apiFetch( { path: '/fpig/v1/delivery', method: 'POST', data: { action } } );
				setDelivery( next );
			} catch ( e ) {
				setErr( ( e && e.message ) || __( 'Could not update delivery.' ) );
			}
			setBusy( false );
			setArmed( false );
		};
		// The server test is the browser's, not a loopback: fetch the bundled
		// test image (its folder ships an .htaccess rewrite); if the server
		// honours it, a WebP-accepting request comes back as image/webp. This
		// goes through the full server stack the way a real image does, so it
		// never deadlocks a worker or races LiteSpeed's .htaccess reload.
		// true = server served WebP (use .htaccess), false = it did not (use
		// <picture>), null = could not tell (let the server decide by type).
		// Timed out so a stalled fetch can never hang the button.
		// The test folder carries the very rules "Set up delivery" installs, so
		// one fetch per format shows what the host's rewrite will serve — and
		// whether it adds the Vary: Accept header a CDN or proxy cache needs.
		const fetchTest = async ( accept ) => {
			const base = settings.deliveryTestUrl || '';
			const ctrl = new AbortController();
			const timer = setTimeout( () => ctrl.abort(), 4000 );
			const url = base + ( -1 === base.indexOf( '?' ) ? '?' : '&' ) + 'cb=' + Date.now() + Math.random();
			try {
				const res = await fetch( url, { headers: { Accept: accept }, cache: 'no-store', signal: ctrl.signal } );
				return {
					type: ( res.headers.get( 'content-type' ) || '' ).toLowerCase(),
					vary: -1 !== ( res.headers.get( 'vary' ) || '' ).toLowerCase().indexOf( 'accept' ),
				};
			} finally {
				clearTimeout( timer );
			}
		};
		const probeHtaccess = async () => {
			if ( ! settings.deliveryTestUrl ) {
				return null;
			}
			try {
				const webp = await fetchTest( 'image/webp,*/*' );
				const avif = await fetchTest( 'image/avif,image/webp,*/*' );
				const webpOk = -1 !== webp.type.indexOf( 'image/webp' );
				const avifOk = -1 !== avif.type.indexOf( 'image/avif' );
				return { webp: webpOk, avif: avifOk, vary: ( webpOk && webp.vary ) || ( avifOk && avif.vary ) };
			} catch ( e ) {
				return null; // aborted or blocked — inconclusive
			}
		};
		const [ probe, setProbe ] = useState( null );
		const onSetup = async () => {
			setBusy( true );
			setErr( '' );
			try {
				const p = await probeHtaccess();
				setProbe( p );
				const action = null === p ? 'auto' : ( p.webp ? 'htaccess' : 'picture' );
				const next = await apiFetch( { path: '/fpig/v1/delivery', method: 'POST', data: { action } } );
				setDelivery( next );
			} catch ( e ) {
				setErr( ( e && e.message ) || __( 'Could not update delivery.' ) );
			}
			setBusy( false );
		};

		return h( Panel, { title: __( 'Delivery' ), stateLabel, stateTone },
			h( 'div', { className: 'fpig-delivery' },
				by && h( 'p', { className: 'fpig-delivery-ok' },
					sprintf( __( 'WebP/AVIF delivery is handled by %s. The sidecar files Flying Pigs writes (photo.jpg.webp) are exactly what it serves, so there is nothing to do.' ), by ) ),

				! by && self && h( Fragment, null,
					h( 'p', { className: 'fpig-delivery-ok' }, 'htaccess' === method
						? __( 'Delivery is set up by Flying Pigs, via a rewrite in your site .htaccess: when the browser accepts WebP or AVIF and a sidecar exists, that is served; otherwise the original. Already-loaded images may be cached by the browser — hard-refresh (or clear the cache) to see the switch.' )
						: __( 'Delivery is set up by Flying Pigs, by wrapping your images in a <picture> tag on the page so browsers pick the AVIF or WebP sidecar, falling back to the original. Test your theme, then flush any page cache; already-loaded images may need a hard-refresh to switch.' ) ),
					'htaccess' === method && probe && h( 'p', { className: 'fpig-adv-help fpig-delivery-probe' },
						sprintf( __( 'Server test: WebP %s · AVIF %s · Vary header %s.' ), probe.webp ? __( 'served' ) : __( 'not served' ), probe.avif ? __( 'served' ) : __( 'not served' ), probe.vary ? __( 'present' ) : __( 'missing' ) ),
						! probe.avif && ' ' + __( 'Browsers get WebP; this host\'s rewrite did not serve the AVIF test file.' ),
						! probe.vary && ' ' + __( 'Without Vary: Accept a CDN or proxy cache may hand one browser the format another asked for; if you use one, prefer the <picture> method.' ) ),
					canManage && h( 'div', { className: 'fpig-adv-buttons', style: { margin: '10px 0 0' } },
						h( Button, { variant: 'secondary', size: 'compact', isDestructive: true, disabled: busy, onClick: () => apply( 'off' ) }, busy ? __( 'Turning off…' ) : __( 'Turn delivery off' ) ) ) ),

				! by && ! self && h( Fragment, null,
					candidates.length
						? h( 'p', null, sprintf( __( 'These installed plugins can serve next-gen images — open one and turn its WebP/AVIF delivery on: %s. Or let Flying Pigs handle it below.' ), candidates.join( ', ' ) ) )
						: h( 'p', null, webpOnlyAvif
							? __( 'Nothing is serving the AVIF files yet, so visitors get the WebP. Flying Pigs writes the AVIF beside each WebP; let it set up delivery, or install a delivery plugin.' )
							: __( 'Nothing is serving the WebP/AVIF files yet, so visitors still get the JPEG or PNG. Flying Pigs writes the next-gen files; let it set up delivery, or install a delivery plugin.' ) ),
					h( 'p', { className: 'fpig-adv-help' }, __( 'Flying Pigs will test your server and turn on whichever delivery works: a server rewrite where the host honours it, otherwise a <picture> tag on the page. Reversible any time.' ) ),
					canManage && h( 'div', { className: 'fpig-adv-buttons', style: { margin: '4px 0 0' } },
						h( Button, { variant: 'secondary', size: 'compact', disabled: busy, onClick: onSetup }, busy ? __( 'Testing your server…' ) : __( 'Set up delivery for me' ) ) ),
					err && h( 'p', { className: 'fpig-note-error' }, err )
				)
			)
		);
	}

	/* Free: the Pro panel in place, disabled and badged, so what Pro adds is
	 * visible where it would be used. ("pro-stub" marks the lines the build's
	 * Pro-symbol check may pass: they name the feature, they do not do it.) */
	function MarkProStub() {
		return h( Panel, { title: __( 'Watermark' ), stateLabel: __( 'off' ), pro: true }, // pro-stub
			h( Toggle, { label: __( 'Add watermark to uploaded images' ), checked: false, disabled: true, onChange: () => {} } ), // pro-stub
			h( 'p', { className: 'fpig-adv-help' }, __( 'Bring your own, or build one in the maker with your text and logo. It is applied in the browser before upload, on every size, when Optimize original is on. Flying Pigs Pro.' ) )
		);
	}

	const SETTINGS_PANELS = {
		media: MediaGroupPanel,
		sizes: SizesPanel,
		delivery: DeliveryPanel,
		...( 'undefined' === typeof FPIG_PRO_BUILD ? { watermark: MarkProStub } : {} ), // pro-stub
		advanced: AdvancedPanel,
	};
	const PANEL_KEYS = Object.keys( SETTINGS_PANELS );

	/* What Start is doing before the run shows, for the progress card: the
	 * steps before the first file (saving settings, the engine probe, the
	 * session sweep) take seconds on a slow host, and a click with nothing
	 * on screen reads as a click that did nothing. Module-level so the
	 * pop-out's card, which renders on its own tick, sees it too. */
	let startPhase = '';
	/* The engine-down notice has been shown once on this page: Start after
	 * that uploads the server way, as the notice says. */
	let engineNoticeShown = false;
	/* Warm the engine when files are dropped, so Start usually finds a worker
	 * already up instead of paying the boot (fetch, compile, 1 GB heap) then.
	 * A failure here marks the device engine-down exactly as the Start probe
	 * would; Start then shows the notice. The pool drains only after a run,
	 * so the warm worker keeps until Start. */
	let engineWarming = false;
	function warmEngine() {
		if ( ! clientSideSupported || vipsEngineDown || vipsEverAnswered || ! settings.vipsWorkerUrl || engineWarming ) {
			return;
		}
		engineWarming = true;
		probeEngine().catch( () => null ).finally( () => {
			engineWarming = false;
		} );
	}
	/* Boot one engine worker and wait for its first answer. False when the
	 * engine cannot run here (markEngineDown has fired: a boot error from the
	 * worker, a worker dead before answering, or no answer at all in time). */
	async function probeEngine( timeoutMs = 60000 ) {
		let timer;
		try {
			await Promise.race( [
				vipsRpc( 'ping', {} ),
				new Promise( ( resolve, reject ) => {
					timer = setTimeout( () => {
						const stuck = abortEngineFiles();
						const error = new Error( stuck
							? sprintf( __( 'the engine files were still downloading after %1$d seconds (%2$s)' ), Math.round( timeoutMs / 1000 ), stuck )
							: sprintf( __( 'no answer from the image engine after %d seconds' ), Math.round( timeoutMs / 1000 ) ) );
						error.fpigEngineDown = true;
						reject( error );
					}, timeoutMs );
				} ),
			] );
			return true;
		} catch ( error ) {
			if ( error && error.fpigEngineDown ) {
				markEngineDown( vipsEngineDownReason || error.message );
				return false;
			}
			return true; // some other error: the run finds out per file, as before
		} finally {
			clearTimeout( timer );
		}
	}

	function App() {
		// The engine-unavailable notice: shown once, when a run refused to
		// start because the engine could not boot on this device.
		const [ engineNotice, setEngineNotice ] = useState( '' );
		const [ rows, setRows ] = useState( [] );
		const [ staged, setStaged ] = useState( [] );
		const [ runStatus, setRunStatus ] = useState( 'idle' ); // idle|running|paused
		const [ listSearch, setListSearch ] = useState( '' );
		const [ listStatus, setListStatus ] = useState( 'all' );
		// Masthead "UPLOAD ISSUES n" (the desktop app's badge): every row that
		// failed, with its message, in one place; a name shows that row in the list.
		const issues = useMemo( () => rows.filter( ( r ) => 'error' === r.status ), [ rows ] );
		const issueText = ( row ) => row.lines
			? row.lines.map( ( line ) => 'string' === typeof line ? line : line.label + line.text ).join( ' ' )
			: ( row.detail || '' );
		const revealIssue = ( row ) => {
			setIssuesOpen( false );
			setListStatus( 'all' );
			setListSearch( row.name );
			if ( resultsRef.current ) {
				resultsRef.current.scrollIntoView( { block: 'start', behavior: 'smooth' } );
			}
		};
		// The list's unfiltered height, held as a minimum while a search or
		// status filter is on, so a shorter match list does not shrink the
		// page and shift everything under the pointer.
		const resultsRef = useRef( null );
		const resultsFullHeight = useRef( 0 );
		const listFiltered = '' !== listSearch.trim() || 'all' !== listStatus;
		useEffect( () => {
			if ( ! listFiltered && resultsRef.current ) {
				resultsFullHeight.current = resultsRef.current.offsetHeight;
			}
		} );
		const popOut = useProgressPopOut( 'idle' !== runStatus );
		// Live values for startUpload, whose memoised closure would otherwise
		// see the first render's.
		const popOutRef = useRef( popOut );
		popOutRef.current = popOut;
		const runStatusRef = useRef( runStatus );
		runStatusRef.current = runStatus;
		// The step Start is on before the run shows (see startPhase).
		const [ startStep, setStartStep ] = useState( '' );
		const phase = ( text ) => {
			startPhase = text;
			setStartStep( text );
		};
		const [ netErr, setNetErr ] = useState( { failed: networkErrorTotal, requests: networkRequestTotal } );
		const [ netErrOpen, setNetErrOpen ] = useState( false );
		const [ issuesOpen, setIssuesOpen ] = useState( false );
		useEffect( () => {
			const onNetErr = () => setNetErr( { failed: networkErrorTotal, requests: networkRequestTotal } );
			window.addEventListener( 'fpig-network-error', onNetErr );
			return () => window.removeEventListener( 'fpig-network-error', onNetErr );
		}, [] );
		// Run options persist per user login (user meta via /fpig/v1/run-options).
		const runOpts = settings.runOptions || {};
		let replaceExisting = false;
		let setReplaceExisting = () => {};
		let matchMode = 'webp';
		let setMatchMode = () => {};
		let skuAttach = false;
		let setSkuAttach = () => {};
		const skuRows = useRef( new Map() ).current; // attachment id → its row's lines, for the photos-to-products correction
		// Live values for startUploadInner. Its memoised closure does not list
		// these, so a toggle flipped after the files were staged never reached
		// the run: the Woo attach quietly did nothing and the overwrite match
		// mode used the previous choice.
		const skuAttachRef = useRef( skuAttach );
		skuAttachRef.current = skuAttach;
		const matchModeRef = useRef( matchMode );
		matchModeRef.current = matchMode;
		const [ fileDateMode, setFileDateMode ] = useState(
			[ 'current', 'file', 'custom' ].includes( runOpts.fileDateMode ) ? runOpts.fileDateMode : 'current' );
		const [ customDate, setCustomDate ] = useState( 'string' === typeof runOpts.customDate ? runOpts.customDate : '' );
		const [ setPostDate, setSetPostDate ] = useState( !! runOpts.setPostDate );
		const [ postDateMode, setPostDateMode ] = useState(
			[ 'current', 'file', 'custom' ].includes( runOpts.postDateMode ) ? runOpts.postDateMode : 'current' );
		const [ postCustomDate, setPostCustomDate ] = useState( 'string' === typeof runOpts.postCustomDate ? runOpts.postCustomDate : '' );
		// One selected folder id per detected folder provider.
		const [ folderSel, setFolderSel ] = useState(
			runOpts.folderSel && 'object' === typeof runOpts.folderSel ? runOpts.folderSel : {} );
		const [ , setUsageTick ] = useState( 0 );
		useEffect( () => {
			const bump = () => setUsageTick( ( t ) => t + 1 );
			window.addEventListener( 'fpig-usage', bump );
			return () => window.removeEventListener( 'fpig-usage', bump );
		}, [] );
		// Re-render when the media settings change so the staged-thumbnail
		// gallery rebuilds (e.g. Auto Rotate flips the preview orientation).
		const [ , setConfigTick ] = useState( 0 );
		useEffect( () => {
			const bump = () => setConfigTick( ( t ) => t + 1 );
			window.addEventListener( 'fpig-media-config', bump );
			window.addEventListener( 'fpig-engine', bump );
			return () => {
				window.removeEventListener( 'fpig-media-config', bump );
				window.removeEventListener( 'fpig-engine', bump );
			};
		}, [] );
		const runOptsBooted = useRef( false );
		useEffect( () => {
			// Skip the mount pass — only user changes hit the server.
			if ( ! runOptsBooted.current ) {
				runOptsBooted.current = true;
				return;
			}
			const timer = setTimeout( () => {
				const data = { fileDateMode, customDate, setPostDate, postDateMode, postCustomDate, folderSel };
				apiFetch( {
					path: '/fpig/v1/run-options',
					method: 'POST',
					data,
				} ).catch( () => { /* silent, like panel autosave */ } );
			}, 600 );
			return () => clearTimeout( timer );
		}, [ replaceExisting, matchMode, skuAttach, fileDateMode, customDate, setPostDate, postDateMode, postCustomDate, folderSel ] );
		const [ dragOver, setDragOver ] = useState( false );
		const [ summary, setSummary ] = useState( null );
		// Browser processing switched in Advanced: redraw what depends on it.
		const [ , bumpClientSide ] = useState( 0 );
		useEffect( () => {
			const bump = () => bumpClientSide( ( t ) => t + 1 );
			window.addEventListener( 'fpig-clientside', bump );
			return () => window.removeEventListener( 'fpig-clientside', bump );
		}, [] );
		// A Custom date that was never entered must not start a run.
		const validDate = ( ymd ) => /^\d{4}-\d{2}-\d{2}$/.test( ymd || '' ) && ! isNaN( new Date( ymd + 'T12:00:00' ).getTime() );
		const fileDateMissing = 'custom' === fileDateMode && ! validDate( customDate );
		let postDateMissing = false;
		let capBlocked = false;
		const dateMissing = fileDateMissing || postDateMissing;
		const [ panelOrder, setPanelOrder ] = useState( () => {
			try {
				const stored = JSON.parse( localStorage.getItem( 'fpig-panel-order' ) || '[]' );
				const valid = stored.filter( ( k ) => PANEL_KEYS.includes( k ) );
				if ( valid.length === PANEL_KEYS.length ) {
					return valid;
				}
			} catch ( e ) { /* storage unavailable or corrupt */ }
			return [ ...PANEL_KEYS ];
		} );
		const [ dragKey, setDragKey ] = useState( null );
		const dragFrom = useRef( null );
		const panelOrderRef = useRef( panelOrder );
		panelOrderRef.current = panelOrder;

		// Row patches are coalesced: a file emits ~15 progress ticks and each
		// setRows re-renders the whole App (settings panels + every result
		// row). On a second run in the same page the table already holds
		// the first run's rows, so per-tick renders were doubling run time
		// on big sets. One state update per ~120ms, memoized rows below.
		const pendingPatches = useRef( new Map() );
		const patchTimer = useRef( 0 );
		const patchRow = useCallback( ( id, patch ) => {
			const pending = pendingPatches.current;
			pending.set( id, { ...( pending.get( id ) || {} ), ...patch } );
			if ( ! patchTimer.current ) {
				patchTimer.current = setTimeout( () => {
					patchTimer.current = 0;
					const batch = new Map( pending );
					pending.clear();
					setRows( ( prev ) => prev.map( ( r ) => ( batch.has( r.id ) ? { ...r, ...batch.get( r.id ) } : r ) ) );
				}, 120 );
			}
		}, [] );

		// The desktop app's popup appears the moment a run stops, with a line
		// saying active uploads may take a few seconds to finish; the numbers
		// settle when they have. Until then the controls read WAIT.
		const showSettling = () => {
			if ( runStats ) {
				setSummary( { ...runStats, seconds: ( ( Date.now() - runStats.startedAt ) / 1000 ).toFixed( 2 ), settling: true } );
			}
		};
		runControl.onNetworkStop = () => { setRunStatus( 'stopping' ); showSettling(); };
		runControl.onIdle = () => {
			setRunStatus( 'idle' );
			// After a STOP, everything in flight has settled and any row still
			// in a transient state reads as stopped. Only then: on a normal
			// end a row's final patch can still be in the 120ms coalescing
			// window, and sweeping it would overwrite its real outcome.
			if ( runStats && runStats.stopReason ) {
				setRows( ( prev ) => prev.some( ( r ) => PENDING_STATUSES.has( r.status ) )
					? prev.map( ( r ) => {
						if ( ! PENDING_STATUSES.has( r.status ) ) {
							return r;
						}
						// A stop by the network monitor fails what it left behind, with its reason.
						if ( runControl.networkStopped ) {
							runStats.errors++;
							return { ...r, status: 'error', detail: runStats.stopReason, lines: null };
						}
						return { ...r, status: 'stopped', detail: __( 'Stopped before upload.' ), lines: null };
					} )
					: prev );
			}
			if ( runStats && ( runStats.files || runStats.errors || runStats.stopReason ) ) {
				runStats.coffee = coffeeDue( runStats );
				setSummary( { ...runStats, seconds: ( ( Date.now() - runStats.startedAt ) / 1000 ).toFixed( 2 ) } );
				runStats = null;
			}
			// Nothing queued or in flight: drop this session's staging dir
			// (and any older one still remembered) on the server.
			cleanupSessions( true );
		};

		const stageFiles = useCallback( ( files ) => {
			setStaged( ( prev ) => {
				// No duplicates: same name + size + mtime is the same file.
				const fileKey = ( f ) => f.name + '\u0000' + f.size + '\u0000' + f.lastModified;
				const seen = new Set( prev.map( ( s ) => fileKey( s.file ) ) );
				const additions = [];
				for ( const file of files ) {
					if ( file.name.startsWith( '.' ) || seen.has( fileKey( file ) ) ) {
						continue;
					}
					seen.add( fileKey( file ) );
					additions.push( {
						id: nextStagedId++,
						file,
						isImage: /^image\//.test( file.type ),
					} );
				}
				if ( additions.some( ( a ) => a.isImage ) ) {
					warmEngine();
				}
				return additions.length ? [ ...prev, ...additions ] : prev;
			} );
		}, [] );

		const unstage = useCallback( ( id ) => {
			setStaged( ( prev ) => prev.filter( ( s ) => s.id !== id ) );
		}, [] );

		const clearStaged = useCallback( () => {
			setStaged( [] );
		}, [] );

		// Empty the results list between runs: back-to-back uploads are hard
		// to tell apart when the previous run's rows are still there.
		const clearList = useCallback( () => {
			setRows( [] );
			setSummary( null );
			setListSearch( '' );
			setListStatus( 'all' );
		}, [] );

		const startUploadInner = useCallback( async () => {
			if ( ! staged.length || dateMissing ) {
				return;
			}
			// Pop the progress out now, while the Start click still counts as
			// a user gesture (the browser refuses the window otherwise, and
			// the gesture expires within seconds — so before any await).
			if ( PIP_SUPPORTED && false !== advancedConfig.autoPopOut && 'idle' === runStatusRef.current ) {
				popOutRef.current.open();
			}
			// Close every settings accordion, then apply any settings changed
			// since the last sweep before running.
			window.dispatchEvent( new Event( 'fpig-collapse-panels' ) );
			phase( __( 'Saving settings' ) );
			await flushSettings();
			// Before the first file: can the engine start on this device at all?
			// (Once any worker on the page has answered, it can.) If not, the
			// run does not start: the page switches to server-side sizes, the
			// options that need the engine disable, and a notice says so; Start
			// again uploads that way. The drop warmed the engine, so this is
			// usually already answered; when the warm-up found it down, the
			// notice is still owed here, once.
			if ( clientSideSupported && ! vipsEverAnswered && settings.vipsWorkerUrl ) {
				// A verdict with no cause gets one more probe, with a shorter
				// wait; a boot error (the heap refused) stands.
				const secondChance = forgetEngineDown();
				if ( ! vipsEngineDown ) {
					phase( __( 'Checking the image engine' ) );
				}
				if ( vipsEngineDown ? ! engineNoticeShown : ! ( await probeEngine( secondChance ? 20000 : 60000 ) ) ) {
					if ( engineNoticeShown ) {
						// Said once already: this Start uploads the server way.
					} else {
						engineNoticeShown = true;
						setEngineNotice( vipsEngineDownReason || __( 'no error details' ) );
						return;
					}
				}
			}
			// Leftovers of earlier sessions from this browser go first; this
			// session is remembered from now on and cleaned when the run ends.
			phase( __( 'Clearing old sessions' ) );
			await cleanupSessions( false );
			rememberSession( sessionId );
			runControl.stopped = false;
			runControl.networkStopped = false;
			runControl.paused = false;
			runControl.capStopped = false;
			netMonitor.since = 0; // fresh failure clock per run
			netMonitor.streak = 0;
			setRunStatus( 'running' );
			phase( '' );
			// New run (not an addition to an active one): fresh stats.
			if ( ! runStats ) {
				runStats = newRunStats();
				if ( settings.host ) {
					( settings.host.facts || [] ).forEach( ( line ) => fpigLog( 2, 'host: ' + line ) );
					( settings.host.warnings || [] ).forEach( ( line ) => fpigLog( 1, 'host warning: ' + line ) );
				}
				resetNetworkLedger();
				resetVipsPoolHealth();
				cancelPoolDrain();
				// The pause-every clock starts with the run, not the page load.
				throttleState.lastPauseAt = Date.now();
				// Adaptive batch size starts from the full limit each run.
				wireSpeedEma = 0;
				serverShareEma = 0;
				runPlanBytes = 0;
				runSentBytes = 0;
				'undefined' === typeof FPIG_PRO_BUILD && fpigLog( 2, 'upload lanes: 1' );
				adaptiveBatchBytes = 0;
				// Pre-filled with zeros, like the desktop, so the trace
				// scrolls in from the right instead of growing from the left.
				progressSamples.length = 0;
				for ( let i = 0; i < PROGRESS_SAMPLES; i++ ) {
					progressSamples.push( { p: 0, q: 0, qMB: 0, qItems: 0 } );
				}
			}
			setSummary( null );

			const files = staged.map( ( s ) => s.file );
			setStaged( [] );

			const newRows = files.map( ( file ) => ( {
				id: nextRowId++,
				file,
				name: file.name,
				type: file.type,
				// No thumbnail until the entry is done: it is then made from
				// the smallest processed part (a few KB), never from the
				// original, which Chrome would decode in full to draw 40px.
				thumb: '',
				status: 'queued',
				detail: '',
				url: '',
			} ) );
			setRows( ( prev ) => [ ...newRows, ...prev ] );
			runStats.total += newRows.length;
			planBatches( files );


			for ( const row of newRows ) {
				enqueueJob( async () => {
					try {
						await waitWhilePaused();
						await waitForQueueSpace( ( msg ) => patchRow( row.id, { status: 'held', detail: msg } ) );
						if ( runControl.stopped ) {
							patchRow( row.id, { status: 'stopped', detail: '' } );
							return;
						}
						{
							const procStart = performance.now();
							let processed;
							procBusy++;
							try {
								const runOptions = { fileDateMode, customDate, setPostDate, postDateMode, postCustomDate, folders: folderSel };
								processed = await processFile(
									row.file,
									runOptions,
									( msg ) => patchRow( row.id, { status: 'working', detail: msg } )
								);
							} finally {
								procBusy--;
							}
							if ( runStats ) {
								runStats.procMs += performance.now() - procStart;
								runStats.procCount++;
								runStats.poolPeak = Math.max( runStats.poolPeak, vipsPool.length );
							}
							patchRow( row.id, { status: 'batched', detail: __( 'waiting for batch to fill' ) } );
							queueForUpload( processed, {
								onSent: ( msg ) => patchRow( row.id, { status: 'uploading', detail: msg } ),
								onRetry: ( msg ) => patchRow( row.id, { status: 'retrying', detail: msg } ),
								onError: ( error ) => {
									if ( error && error.stopped ) {
										patchRow( row.id, { status: 'stopped', detail: error.message } );
										return;
									}
									if ( runStats ) {
										runStats.errors++;
									}
									patchRow( row.id, {
										status: 'error',
										detail: ( error && error.message ) || __( 'Upload failed' ),
									} );
								},
								onDone: ( result ) => {
									const stats = ( processed.item && processed.item.stats ) || {};
									// Swap the row thumbnail from the full-size original
									// (Chrome decodes the whole image to draw 40px) to the
									// smallest processed sub-size, and drop the big one.
									let thumbBlob = null;
									for ( const part of processed.parts || [] ) {
										if ( part.blob && /^image\/(jpeg|png|webp|gif)$/.test( part.blob.type ) && ( ! thumbBlob || part.blob.size < thumbBlob.size ) ) {
											thumbBlob = part.blob;
										}
									}
									let thumbPatch = {};
									if ( thumbBlob ) {
										if ( row.thumb ) {
											URL.revokeObjectURL( row.thumb );
										}
										row.thumb = URL.createObjectURL( thumbBlob );
										thumbPatch = { thumb: row.thumb };
									}
									if ( runStats ) {
										runStats.files++;
										if ( result.overWritten ) {
											runStats.replaced++;
										}
										let booked = false;
										if ( ! booked && stats.inBytes && stats.outBytes ) {
											runStats.mainIn += stats.inBytes;
											runStats.mainOut += stats.outBytes;
											runStats.mainCount++;
										}
									}
									// Detail lines styled after optimizer plugin
									// result columns: savings, size, WebP, time.
									const kb = ( b ) => ( b / 1024 ).toFixed( 1 ) + ' KB';
									const lines = [];
									if ( stats.optimizeSkipped ) {
										lines.push( sprintf( __( 'Not optimized: %s' ), stats.optimizeSkipped ) );
									}
									if ( stats.inBytes && stats.outBytes && stats.outBytes < stats.inBytes ) {
										lines.push( sprintf(
											__( 'Reduced by %s' ),
											( ( 1 - stats.outBytes / stats.inBytes ) * 100 ).toFixed( 1 ) + '%'
										) );
									}
									if ( stats.outBytes ) {
										lines.push( sprintf( __( 'Image Size: %s' ), kb( stats.outBytes ) ) );
									}
									if ( stats.webpBytes ) {
										lines.push( { label: __( 'WebP: ' ), text: kb( stats.webpBytes ), href: result.url ? result.url + '.webp' : '' } );
									}
									if ( stats.avifBytes ) {
										lines.push( { label: __( 'AVIF: ' ), text: kb( stats.avifBytes ), href: result.url ? result.url + '.avif' : '' } );
									}
									if ( ! lines.length && row.file ) {
										// Documents, audio, video: nothing was processed, so say what went up.
										lines.push( sprintf( __( 'File size: %s' ), fmtSize( row.file.size ) ) );
									}
									patchRow( row.id, {
										...thumbPatch,
										status: result.overWritten ? 'overwritten' : 'done',
										lines,
										url: result.url || '',
										// Relative link resolves against wp-admin.
										editUrl: result.attachmentId ? 'post.php?post=' + result.attachmentId + '&action=edit' : '',
									} );
								},
							} );
						}
					} catch ( error ) {
						if ( error && error.stopped ) {
							patchRow( row.id, { status: 'stopped', detail: error.message } );
							return;
						}
						if ( runStats ) {
							runStats.errors++;
						}
						patchRow( row.id, {
							status: 'error',
							detail: ( error && error.message ) || __( 'Upload failed' ),
						} );
					}
				} );
			}
		}, [ staged, replaceExisting, fileDateMode, customDate, setPostDate, postDateMode, postCustomDate, folderSel, patchRow, dateMissing ] );
		/* Start disables the moment it is clicked. The steps before the run
		 * shows (saving settings, probing the engine, clearing old sessions)
		 * take seconds on a slow host, and a second click in that window
		 * queued every file twice. The ref answers a click that lands before
		 * React has re-rendered the disabled button. */
		const startingRef = useRef( false );
		const [ starting, setStarting ] = useState( false );
		const startUpload = useCallback( async () => {
			if ( startingRef.current ) {
				return;
			}
			startingRef.current = true;
			setStarting( true );
			phase( __( 'Starting' ) );
			try {
				await startUploadInner();
			} finally {
				startingRef.current = false;
				setStarting( false );
				phase( '' );
			}
		}, [ startUploadInner ] );

		let dropSub = __( 'Every size and every WebP/AVIF companion is made in your browser before anything uploads.' );
		if ( vipsEngineDown ) {
			dropSub = __( 'The image engine could not start on this device, so the originals upload as they are and WordPress makes the sizes on the server.' );
		} else if ( ! clientSideSupported ) {
			dropSub = clientSideSwitchedOff
				? __( 'Browser processing is off: the originals upload as they are and WordPress makes the sizes on the server.' )
				: __( 'This page is not cross-origin isolated, so the originals upload as they are and WordPress makes the sizes on the server.' );
		}
		const onDrop = useCallback( async ( event ) => {
			event.preventDefault();
			setDragOver( false );
			stageFiles( await filesFromDataTransfer( event.dataTransfer ) );
		}, [ stageFiles ] );

		const [ runNote, setRunNote ] = useState( '' );
		const pauseRun = () => { runControl.paused = true; setRunStatus( 'paused' ); };
		const resumeRun = () => { runControl.paused = false; loginPauseReason = ''; setRunNote( '' ); setPopOutTitle( __( 'Upload progress' ) ); wakeRunWaiters(); notifyProgress( true ); setRunStatus( 'running' ); pump(); };
		runControl.onLoginPause = ( reason ) => { setRunNote( reason ); setRunStatus( 'paused' ); };
		runControl.onResume = resumeRun;
		// Whether the login still stands, checked once a minute by asking for
		// a REST nonce (the answer is "0" once the login has ended). Core's own
		// "Session expired" dialog is off on this page — its login frame cannot
		// load under cross-origin isolation — and its heartbeat is often
		// switched off by other plugins, so the page checks for itself.
		// Between runs the note is the only sign; during a run the batch path
		// pauses with the same words.
		useEffect( () => {
			let stopped = false;
			const check = async () => {
				if ( stopped || 'idle' !== runStatusRef.current ) {
					return; // a run finds out on its next batch and pauses itself
				}
				const alive = await refreshRestNonce();
				if ( stopped ) {
					return;
				}
				if ( ! alive ) {
					setRunNote( ( note ) => note || __( 'WordPress login expired — log in again in another tab' ) );
				} else {
					setRunNote( ( note ) => ( note && ! runControl.paused ? '' : note ) );
				}
			};
			const id = setInterval( check, 60000 );
			return () => {
				stopped = true;
				clearInterval( id );
			};
		}, [] );
		const stopAll = () => {
			// A stop by the user ends with the summary too, titled as stopped.
			if ( runStats && ! runStats.stopReason ) {
				runStats.stopReason = __( 'Stopped before the queue finished.' );
			}
			stopRun();
			setRunStatus( 'stopping' );
			showSettling();
		};

		const statusLabels = {
			ready: __( 'Ready' ),
			queued: __( 'Queued' ),
			working: __( 'Processing' ),
			held: __( 'Waiting' ),
			batched: __( 'Batched' ),
			uploading: __( 'Uploading' ),
			retrying: __( 'Retrying' ),
			done: __( 'Done' ),
			overwritten: __( 'Replaced' ),
			error: __( 'Failed' ),
			stopped: __( 'Stopped' ),
		};

		return h( 'div', null,
			engineNotice && h( Modal || 'div', Modal
				? { title: __( 'Browser image engine unavailable' ), className: 'fpig-engine-modal', onRequestClose: () => setEngineNotice( '' ) }
				: { className: 'fpig-engine-modal fpig-engine-notice', role: 'alert' },
				h( 'div', { className: 'fpig-linkcheck-modal-text' },
					h( 'p', null, sprintf( __( 'The image engine could not start on this device: %s' ), engineNotice ) ),
					h( 'p', null, __( 'The upload did not start. On this device the originals now upload as they are and WordPress makes the sizes on the server; the options that need the engine are disabled, and the header says so.' ) ),
					h( 'p', null, __( 'Press Start to upload this way.' ) ),
					h( Button, { variant: 'primary', className: 'fpig-btn-meup', onClick: () => setEngineNotice( '' ) }, __( 'OK' ) )
				) ),
			// Masthead: the page header, in the block editor's idiom — title and
			// version on the left, plan / network / engine state on the right.
			h( 'div', { className: 'fpig-masthead' },
				h( 'div', { className: 'fpig-masthead-left' },
					settings.markUrl && h( 'img', { className: 'fpig-mark', src: settings.markUrl, alt: '', width: 70, height: 32 } ),
					h( 'h2', { className: 'fpig-wordmark' }, __( 'Flying Pigs' ) ),
					h( 'span', { className: 'fpig-version' }, 'v' + ( settings.version || '' ) )
				),
				h( 'div', { className: 'fpig-masthead-right' },
					vipsEngineDown
						? h( 'span', { className: 'fpig-chip fpig-chip--off fpig-chip--engine-down', title: vipsEngineDownReason }, h( 'i' ),
							__( 'Image engine could not start on this device — WordPress makes the sizes on the server' ) )
					: clientSideSupported
						? h( 'span', { className: 'fpig-chip fpig-chip--on' }, h( 'i' ),
							sprintf( __( 'WASM libvips active · ~%dMB batches' ), Math.round( effectiveBatchBytes() / 1048576 ) ) )
						: h( 'span', { className: 'fpig-chip fpig-chip--off' }, h( 'i' ),
							clientSideSwitchedOff
								? __( 'Browser processing off (Advanced) — WordPress makes the sizes on the server' )
								: __( 'Server-side fallback — needs HTTPS + isolation' ) ),
				)
			),
			// Intake: the drop zone is the workspace; staged files live inside it.
			h( 'div', {
				className: 'fpig-drop' + ( dragOver ? ' is-over' : '' ),
				onDragOver: ( e ) => { e.preventDefault(); setDragOver( true ); },
				onDragLeave: () => setDragOver( false ),
				onDrop,
			},
				! staged.length && 'idle' === runStatus && settings.cargoUrl && h( 'img', { className: 'fpig-drop-pig', src: settings.cargoUrl, alt: '', width: 150, height: 71, draggable: false } ),
				h( 'p', { className: 'fpig-drop-title' }, __( 'Drop files or folders here' ) ),
				h( 'p', { className: 'fpig-drop-sub' }, dropSub ),
				h( 'div', { className: 'fpig-drop-actions' },
					h( 'label', { className: 'fpig-btn' },
						__( 'Browse' ),
						h( 'input', {
							type: 'file',
							multiple: true,
							hidden: true,
							onChange: ( e ) => {
								stageFiles( Array.from( e.target.files || [] ) );
								e.target.value = '';
							},
						} )
					),
					// A folder through the file chooser: dropping a folder does
					// not work everywhere (the ChromeOS Files app hands a web page
					// its files but not its folders), and a drag is awkward on a
					// touch screen. The input is made on the click so the drop
					// zone keeps its single file input.
					CAN_PICK_FOLDER && h( 'button', { type: 'button', className: 'fpig-btn fpig-btn-folder', onClick: () => pickFolder( stageFiles ) }, __( 'Browse folder' ) )
				),
				staged.length > 0 && h( Fragment, null,
					h( 'p', { className: 'fpig-staged-note' },
						h( 'b', null, String( staged.length ) ), ' ', __( 'files ready to upload' ), '  ·  ',
						h( 'button', { className: 'button-link', style: { color: '#C4402F' }, onClick: clearStaged }, __( 'Clear all' ) )
					),
				)
			),
			// Transport.
			h( 'div', { className: 'fpig-runbar' },
				h( Button, {
					variant: 'primary',
					// Solid once a run is ready to fire (staged, idle, unblocked);
					// hollow otherwise.
					className: 'fpig-btn--start fpig-btn-meup' + ( !! staged.length && 'idle' === runStatus && ! dateMissing && ! capBlocked && ! starting ? ' is-ready' : '' ),
					size: 'compact',
					// Starting while a run is active just adds to the queue; a
					// Start still getting under way takes no second click.
					disabled: ! staged.length || 'paused' === runStatus || 'stopping' === runStatus || dateMissing || capBlocked || starting,
					onClick: startUpload,
				}, 'stopping' === runStatus ? __( 'Wait…' ) : __( 'Start upload' ) ),
				h( Button, { variant: 'secondary', className: 'fpig-btn-meup', size: 'compact', disabled: 'running' !== runStatus, onClick: pauseRun }, __( 'Pause' ) ),
				h( Button, { variant: 'secondary', className: 'fpig-btn-meup', size: 'compact', disabled: 'paused' !== runStatus, onClick: resumeRun }, __( 'Resume' ) ),
				h( Button, { variant: 'secondary', className: 'fpig-btn-meup', size: 'compact', disabled: 'idle' === runStatus || 'stopping' === runStatus, onClick: stopAll }, __( 'Stop' ) ),
				// The desktop app's badges, beside the buttons: failed requests /
				// requests this run, and failed files / files listed.
					netErr.failed > 0 && h( 'span', { className: 'fpig-neterr' },
						h( Button, {
							className: 'fpig-neterr-btn',
							variant: 'secondary',
							size: 'compact',
							'aria-label': __( 'Failed requests / requests sent this run (click for details)' ),
							onClick: () => setNetErrOpen( ! netErrOpen ),
						}, __( 'Network errors' ), h( 'b', null, netErr.failed + ' / ' + netErr.requests ) ),
						netErrOpen && h( 'div', { className: 'fpig-neterr-list' },
							networkErrors.slice().reverse().map( ( e, i ) =>
								h( 'div', { key: e.at + ':' + i },
									h( 'time', null, new Date( e.at ).toLocaleTimeString() ),
									e.text
								) )
						)
					),
					issues.length > 0 && h( 'span', { className: 'fpig-neterr fpig-issues' },
						h( Button, {
							className: 'fpig-issues-btn',
							variant: 'secondary',
							size: 'compact',
							'aria-label': __( 'Failed files / files listed (click for details)' ),
							onClick: () => setIssuesOpen( ! issuesOpen ),
						}, __( 'Upload issues' ), h( 'b', null, issues.length.toLocaleString() + ' / ' + rows.length.toLocaleString() ) ),
						issuesOpen && h( 'div', { className: 'fpig-neterr-list fpig-issues-list' },
							h( 'div', { className: 'fpig-issues-head' }, __( 'Click a file name to show it in the list.' ) ),
							issues.slice( 0, 500 ).map( ( r ) =>
								h( 'div', { key: r.id },
									h( 'button', { type: 'button', className: 'button-link fpig-issues-name', onClick: () => revealIssue( r ) }, r.name ),
									issueText( r )
								) ),
							issues.length > 500 && h( 'div', { className: 'fpig-issues-head' }, sprintf( __( '…and %s more; filter the list by Failed for all of them.' ), ( issues.length - 500 ).toLocaleString() ) )
						)
					),
				// The progress card says a run is on; only a pause needs a word.
				( 'paused' === runStatus || runNote ) && h( 'em', { className: 'fpig-run-note' + ( runNote ? ' fpig-run-note--warn' : '' ) }, runNote || __( 'Paused' ) )
			),
			// Run options.
			// Run options and settings are locked while a run is in progress —
			// jobs read config as they start, so mid-run edits would apply to
			// an unpredictable subset of files.
			h( 'fieldset', { className: 'fpig-options fpig-lockable' + ( 'idle' !== runStatus ? ' fpig-locked' : '' ), disabled: 'idle' !== runStatus },
				// Row 1: file date (Pro) and any media-folder plugin's folder.
				// Free fixes the file date to Current — WordPress's own behaviour,
				// files land in this month's uploads folder — so the picker is
				// Pro. In Free the row shows only when a media-folder plugin gives
				// it a folder dropdown; otherwise there is nothing to show.
				h( 'div', { className: 'fpig-options-row' },
					'undefined' === typeof FPIG_PRO_BUILD && h( 'div', { className: 'fpig-opt-group' },
						h( 'span', { className: 'fpig-opt-label' }, __( 'File date' ), h( ProBadge ) ),
						h( ModeGroup, { name: 'fpig-file-date', value: 'current', disabled: true, onChange: () => {} } ),
						h( 'span', { className: 'fpig-opt-hint' }, __( 'Free files under this month. Pro: the file\'s date, or one you pick.' ) )
					),
					// One dropdown per detected media-folder plugin (RML, FileBird,
					// CatFolders, or an attachment folder taxonomy).
					( settings.folders || [] ).filter( ( src ) => src.folders.length > 0 ).map( ( src ) => {
						const byParent = {};
						for ( const f of src.folders ) {
							( byParent[ f.parent ] = byParent[ f.parent ] || [] ).push( f );
						}
						const options = [ { value: '0', label: __( '— none —' ) } ];
						// A native <select> collapses ordinary spaces, so the tree
						// showed as a flat list; non-breaking spaces survive, the
						// way WordPress's own parent-page dropdown indents.
						const walk = ( parent, depth ) => {
							for ( const f of byParent[ parent ] || [] ) {
								options.push( { value: String( f.id ), label: '\u00A0\u00A0\u00A0'.repeat( depth ) + f.name } );
								walk( f.id, depth + 1 );
							}
						};
						walk( 0, 0 );
						if ( 1 === options.length ) {
							// Orphaned parents: flat list rather than nothing.
							src.folders.forEach( ( f ) => options.push( { value: String( f.id ), label: f.name } ) );
						}
						// The closed dropdown shows only the chosen folder's name, so a
						// subfolder loses its place in the tree; the path beside it
						// keeps it (Finder's path bar).
						const byId = {};
						for ( const f of src.folders ) {
							byId[ f.id ] = f;
						}
						const chosen = folderSel[ src.provider ] || 0;
						const path = [];
						for ( let f = byId[ chosen ]; f; f = byId[ f.parent ] ) {
							path.unshift( f.name );
						}
						return h( 'div', { key: src.provider, className: 'fpig-opt-group fpig-opt-group--folder' },
							h( 'span', { className: 'fpig-opt-label' }, src.label ),
							h( 'span', { className: 'fpig-folder-pick' },
								h( SelectControl, {
									value: String( chosen ),
									options,
									size: 'compact',
									__nextHasNoMarginBottom: true,
									__next40pxDefaultSize: false,
									onChange: ( v ) => {
										const id = parseInt( v, 10 ) || 0;
										setFolderSel( ( prev ) => ( { ...prev, [ src.provider ]: id } ) );
									},
								} ),
								// Always rendered so the row keeps its height when the choice moves between a top-level folder and a subfolder.
								h( 'span', { className: 'fpig-opt-hint fpig-folder-path' + ( path.length > 1 ? '' : ' is-empty' ) }, path.length > 1 ? path.join( ' \u203A ' ) : '\u00A0' )
							)
						);
					} )
				),
				'undefined' === typeof FPIG_PRO_BUILD && h( 'div', { className: 'fpig-options-row' },
					h( 'div', { className: 'fpig-opt-group' },
						h( Toggle, { label: h( 'span', null, __( 'Overwrite existing files' ), h( ProBadge ) ), checked: false, disabled: true, onChange: () => {} } ), // pro-stub
						h( 'span', { className: 'fpig-opt-hint' }, __( 'Same URLs, references repaired. Pro.' ) )
					)
				),
				'undefined' === typeof FPIG_PRO_BUILD && !! settings.wooPresent && h( 'div', { className: 'fpig-options-row' },
					h( 'div', { className: 'fpig-opt-group' },
						h( Toggle, { label: h( 'span', { className: 'fpig-opt-nowrap' }, __( 'Attach to WooCommerce products by SKU or name' ), h( ProBadge ) ), checked: false, disabled: true, onChange: () => {} } ), // pro-stub
						h( 'span', { className: 'fpig-opt-hint' }, __( 'Photos named by SKU or product name become product images and galleries. Pro.' ) )
					)
				),
				'undefined' === typeof FPIG_PRO_BUILD && h( 'div', { className: 'fpig-options-row' },
					h( 'div', { className: 'fpig-opt-group' },
						h( 'span', { className: 'fpig-opt-label' }, __( 'Post date' ), h( ProBadge ) ),
						h( ModeGroup, { name: 'fpig-post-date', value: 'current', disabled: true, onChange: () => {} } ),
						h( 'span', { className: 'fpig-opt-hint' }, __( 'Free lists under today. Pro: now, the file\'s date, or one you pick.' ) )
					)
				),
			),
			// Run summary console — the desktop app's Upload Complete popup,
			// made a permanent part of the page.
			summary && ( () => {
				const pct = ( b ) => ( b.count && b.in > 0 ? Math.round( ( 1 - b.out / b.in ) * 100 ) + '%' : null );
				// "n/a" when nothing was re-encoded (Optimize Original off, or
				// no byte savings) — a 0% stat reads like a failed optimization.
				const mainSaved = summary.mainCount && summary.mainIn > 0
					? Math.round( ( 1 - summary.mainOut / summary.mainIn ) * 100 )
					: 0;
				const mainPct = mainSaved > 0 ? mainSaved + '%' : __( 'n/a' );
				const na = __( 'n/a' );
				// The desktop app's two rows: main image and the companions, then the thumbnails. Every stat shows, n/a when nothing was made.
				const statRows = [
					[ [ mainPct, __( 'Base Image' ) ], [ pct( summary.comp.webp ) || na, __( 'Add WebP' ) ], [ pct( summary.comp.avif ) || na, __( 'Add AVIF' ) ] ],
					[ [ pct( summary.comp.webpThumb ) || na, __( 'Add WebP Thumbnails' ) ], [ pct( summary.comp.avifThumb ) || na, __( 'Add AVIF Thumbnails' ) ] ],
				];
				const discarded = [
					summary.comp.webp.discarded && sprintf( __( '%d WebP file(s)' ), summary.comp.webp.discarded ),
					summary.comp.avif.discarded && sprintf( __( '%d AVIF file(s)' ), summary.comp.avif.discarded ),
					summary.comp.webpThumb.discarded && sprintf( __( '%d WebP thumbnail(s)' ), summary.comp.webpThumb.discarded ),
					summary.comp.avifThumb.discarded && sprintf( __( '%d AVIF thumbnail(s)' ), summary.comp.avifThumb.discarded ),
				].filter( Boolean );
				const inFlight = Math.min( 100, Math.round( 100 * summary.uploadBusyMs / Math.max( 1, summary.seconds * 1000 ) ) );
				// Under the pill: what happened, in one line, then the savings; the finer readings follow in smaller type.
				const lead = [
					summary.stopReason && h( 'p', { key: 'stop', className: 'fpig-console-sub fpig-console-stop' }, summary.stopReason,
						summary.networkStopped ? ' ' + __( 'Please check your WordPress server and network configuration.' ) : '' ),
					h( 'p', { key: 'line', className: 'fpig-console-sub fpig-console-lead' },
						entriesLine( summary.files, summary.replaced || 0, summary.seconds )
						+ ( summary.errors ? ' ' + sprintf( __( '%d failed.' ), summary.errors ) : '' )
						+ ( summary.retries ? ' ' + ( summary.stopReason
							? sprintf( __( '%d retry attempt(s) before the run stopped.' ), summary.retries )
							: sprintf( __( '%d network error(s) recovered by retry.' ), summary.retries ) ) : '' )
					),
				];
				const savings = [
					h( 'p', { key: 'head', className: 'fpig-console-head' }, __( 'Optimizer Results - Average Savings' ) ),
					h( 'div', { key: 'stats', className: 'fpig-stats' },
						statRows.map( ( row, i ) => h( 'div', { key: i, className: 'fpig-stats-row' },
							row.map( ( [ value, label ] ) =>
								h( 'div', { className: 'fpig-stat' + ( value === na ? ' is-na' : '-' === String( value )[ 0 ] ? ' is-neg' : '' ), key: label }, h( 'span', null, label ), h( 'b', null, value ) ) ) ) ) ),
				];
				const notes = [
					summary.settling && h( 'p', { key: 'settling', className: 'fpig-console-sub fpig-console-note fpig-console-settling' },
						__( 'Active uploads may take several seconds to finish. The controls read WAIT until they do.' ) ),
					summary.serverSizes && h( 'p', { key: 'proc', className: 'fpig-console-sub fpig-console-note' },
						sprintf( summary.engineDown
							? __( 'The image engine could not start on this device: the originals went up as they were and WordPress made the sizes on the server. Uploads were in flight %d%% of the run.' )
							: __( 'Browser processing was off: the originals went up as they were and WordPress made the sizes on the server. Uploads were in flight %d%% of the run.' ),
							inFlight ) ),
					! summary.serverSizes && summary.procCount > 0 && h( 'p', { key: 'proc', className: 'fpig-console-sub fpig-console-note' },
						sprintf(
							__( 'Browser processing: %1$s entries/s (%2$ss per entry with up to %3$d at once, %4$d worker(s) peak). Uploads were in flight %5$d%% of the run.' ),
							( summary.procCount / Math.max( 0.001, summary.seconds ) ).toFixed( 2 ),
							( summary.procMs / summary.procCount / 1000 ).toFixed( 1 ),
							maxConcurrent(),
							summary.poolPeak,
							inFlight
						)
					),
					summary.protocol && h( 'p', { key: 'proto', className: 'fpig-console-sub fpig-console-note' },
						sprintf( __( 'Sent over %s.' ), ( { 'h2': 'HTTP/2', 'h3': 'HTTP/3', 'http/1.1': 'HTTP/1.1' }[ summary.protocol ] || summary.protocol ) ) ),
					discarded.length > 0 && h( 'p', { key: 'disc', className: 'fpig-discards' },
						sprintf( __( 'Discarded (larger than source): %s' ), discarded.join( ', ' ) ) ),
					summary.coffee && h( 'p', { key: 'coffee', className: 'fpig-console-sub fpig-console-note fpig-coffee' },
						__( 'Enjoying the speed? On the hosts we measured, the Media uploader takes two to five times longer. ' ),
						h( 'a', { href: settings.coffee.url, target: '_blank', rel: 'noopener' }, __( 'Buy the pig an ear of corn 🌽' ) ),
						' · ',
						h( 'button', { type: 'button', className: 'fpig-linkbtn fpig-coffee-no', onClick: () => { dismissCoffee(); setSummary( { ...summary, coffee: false } ); } }, __( 'No thanks' ) ) ),
				];
				const title = summary.networkStopped ? __( 'Upload Network Error' ) : summary.stopReason ? __( 'Upload stopped' ) : __( 'Upload complete' );
				// The desktop app's Upload Complete popup: slate panel, the title in a pill, the info mark, the savings in two rows.
				return h( 'div', { className: 'fpig-console fpig-console--meup' + ( summary.stopReason ? ' is-stopped' : '' ) + ( summary.networkStopped ? ' is-network' : '' ), role: 'status', 'aria-live': 'polite' },
					h( 'button', { className: 'fpig-console-x', onClick: () => setSummary( null ), 'aria-label': __( 'Dismiss' ) }, '×' ),
					h( 'span', { className: 'fpig-console-info', 'aria-hidden': true }, 'i' ),
					h( 'div', { className: 'fpig-console-body' },
						! summary.stopReason && ! summary.networkStopped && settings.doneUrl && h( 'img', { className: 'fpig-console-pig', src: settings.doneUrl, alt: '', width: 120, height: 60 } ),
						h( 'p', { className: 'fpig-console-title' }, h( 'span', { className: 'fpig-console-pill' }, title ) ),
						lead, savings, notes
					)
				);
			} )(),
			// Settings live below the machine — set once, then upload.
			// Panels are draggable accordions; the order sticks per browser.
			// The settings are locked for the run anyway, so the live progress
			// block (desktop parity, plus real per-stream upload progress) sits
			// on top of them instead of taking its own space in the page.
			h( 'div', { className: 'fpig-settings-wrap' },
			popOut.popped
				? h( 'div', { className: 'fpig-progress fpig-progress--popped', role: 'status' },
					h( 'p', { className: 'fpig-eyebrow fpig-progress-title' }, h( 'span', null, __( 'Upload progress' ) ) ),
					h( 'p', { className: 'fpig-progress-text' }, __( 'Progress is showing in the pop-out window.' ) ),
					h( 'p', { className: 'fpig-progress-why' },
						__( 'While that window is on screen the browser keeps this upload at full speed, even when you switch to other apps or tabs. Feel free to carry on with other work — just don\'t close this tab. The pop-out closes itself when the upload completes.' ) ),
					h( Button, { variant: 'secondary', size: 'compact', onClick: popOut.close }, __( 'Bring back' ) ) )
				: h( ProgressRow, { running: 'idle' !== runStatus || starting || !! startStep, onPopOut: popOut.open } ),
			h( 'fieldset', { className: 'fpig-lockable' + ( 'idle' !== runStatus ? ' fpig-locked' : '' ), disabled: 'idle' !== runStatus },
			h( 'p', { className: 'fpig-eyebrow' }, __( 'Settings' ) ),
			panelOrder.map( ( key ) =>
				h( 'div', {
					key,
					className: 'fpig-dragwrap' + ( dragKey === key ? ' is-dragging' : '' ),
					onDragOver: ( e ) => {
						if ( ! dragFrom.current || dragFrom.current === key ) {
							return;
						}
						e.preventDefault();
						setPanelOrder( ( prev ) => {
							const next = prev.filter( ( k ) => k !== dragFrom.current );
							next.splice( next.indexOf( key ), 0, dragFrom.current );
							return next;
						} );
					},
					onDrop: ( e ) => e.preventDefault(),
				},
					h( 'span', {
						className: 'fpig-draghandle',
						'aria-label': __( 'Drag to reorder' ),
						draggable: true,
						onDragStart: ( e ) => {
							dragFrom.current = key;
							setDragKey( key );
							e.dataTransfer.effectAllowed = 'move';
						},
						onDragEnd: () => {
							dragFrom.current = null;
							setDragKey( null );
							try {
								localStorage.setItem( 'fpig-panel-order', JSON.stringify( panelOrderRef.current ) );
							} catch ( e ) { /* storage unavailable */ }
						},
					}, '⠿' ),
					h( SETTINGS_PANELS[ key ] )
				)
			) ) ),
			// Per-file results, after all the settings panels. tableLayout
			// fixed + nowrap/ellipsis cells: per-tick status text changes
			// must not re-flow columns (horizontal jitter).
			// ONE list, like core's uploader: files just added sit at the top as
			// "Ready" rows (removable) and turn into queued/processing/done rows
			// in place when the run starts. Rendered a page at a time.
			( staged.length + rows.length ) > 0 && ( () => {
				const allItems = staged.length ? [ ...staged.map( ( s ) => ( {
					id: 'ready-' + s.id,
					readyId: s.id,
					name: s.file.name,
					type: s.file.type,
					thumb: '',
					status: 'ready',
					detail: fmtSize( s.file.size ),
					url: '',
				} ) ), ...rows ] : rows;
				// Search on the name, filter on the status: the list can run to
				// thousands of rows, so finding one file or every failure matters.
				const needle = listSearch.trim().toLowerCase();
				const statusMatch = ( r ) => {
					return 'all' === listStatus || r.status === listStatus;
				};
				const items = allItems.filter( ( r ) =>
					( ! needle || r.name.toLowerCase().includes( needle ) ) && statusMatch( r ) );
				const statusOptions = [ { value: 'all', label: __( 'All statuses' ) } ];
				for ( const key of Object.keys( statusLabels ) ) {
					if ( allItems.some( ( r ) => r.status === key ) ) {
						statusOptions.push( { value: key, label: statusLabels[ key ] } );
					}
				}
				return h( 'div', { className: 'fpig-results', ref: resultsRef, style: listFiltered && resultsFullHeight.current ? { minHeight: resultsFullHeight.current + 'px' } : undefined },
				h( 'div', { className: 'fpig-list-tools' },
					WPC.SearchControl
						? h( WPC.SearchControl, { className: 'fpig-list-search', value: listSearch, placeholder: __( 'Search file names' ), label: __( 'Search file names' ), size: 'compact', __nextHasNoMarginBottom: true, onChange: setListSearch } )
						: h( 'input', { type: 'search', className: 'fpig-list-search', value: listSearch, placeholder: __( 'Search file names' ), onChange: ( e ) => setListSearch( e.target.value ) } ),
					h( SelectControl, { className: 'fpig-list-status', value: listStatus, options: statusOptions, size: 'compact', __nextHasNoMarginBottom: true, __next40pxDefaultSize: false, onChange: setListStatus } ),
					h( 'span', { className: 'fpig-list-count' },
						items.length === allItems.length
							? sprintf( __( '%s files' ), allItems.length.toLocaleString() )
							: sprintf( __( '%1$s of %2$s files' ), items.length.toLocaleString(), allItems.length.toLocaleString() ) ),
					'idle' === runStatus && h( 'button', { className: 'button-link fpig-list-clear', onClick: clearList, title: __( 'Remove every row from the list' ) }, __( 'Clear list' ) )
				),
				h( 'table', null,
					h( 'colgroup', null,
						h( 'col', { style: { width: '38%' } } ),
						h( 'col', { style: { width: '130px' } } ),
						h( 'col' )
					),
					h( 'thead', null, h( 'tr', null,
						h( 'th', null, __( 'File' ) ),
						h( 'th', null, __( 'Status' ) ),
						h( 'th', null, __( 'Detail' ) )
					) ),
					h( 'tbody', null, items.length ? h( LazyList, {
						items,
						renderItem: ( row ) => h( ResultRow, {
							key: row.id,
							row,
							statusLabel: statusLabels[ row.status ] || row.status,
							onRemove: row.readyId ? unstage : null,
						} ),
						sentinel: ( ref, text ) => h( 'tr', { ref }, h( 'td', { colSpan: 3, className: 'fpig-list-more' }, text ) ),
					} )
					// No match: a row of the usual height keeps the page from shifting
					// under the search box while a filter is typed.
					: h( 'tr', null, h( 'td', { colSpan: 3, className: 'fpig-list-empty' }, __( 'No files match.' ) ) ) )
				)
				);
			} )()
		);
	}

	/* Renders a list a page at a time: the first LAZY_PAGE items, then more
	 * whenever the trailing sentinel scrolls into view (of `root`, or the
	 * viewport). Items above the fold are never touched, and a thousand
	 * staged files no longer mean a thousand DOM rows up front. */
	const LAZY_PAGE = 80;
	const fmtSize = ( b ) => b >= 1048576 ? ( b / 1048576 ).toFixed( 1 ) + ' MB' : ( b / 1024 ).toFixed( 0 ) + ' KB';
	function LazyList( { items, renderItem, sentinel, root } ) {
		const [ limit, setLimit ] = useState( LAZY_PAGE );
		const sentinelRef = useRef( null );
		useEffect( () => {
			if ( limit >= items.length || ! sentinelRef.current ) {
				return undefined;
			}
			if ( ! ( 'IntersectionObserver' in window ) ) {
				setLimit( ( l ) => l + LAZY_PAGE );
				return undefined;
			}
			const io = new IntersectionObserver( ( entries ) => {
				if ( entries.some( ( e ) => e.isIntersecting ) ) {
					setLimit( ( l ) => l + LAZY_PAGE );
				}
			}, { root: root && root.current ? root.current : null, rootMargin: '240px' } );
			io.observe( sentinelRef.current );
			return () => io.disconnect();
		}, [ limit, items.length, root ] );
		return h( Fragment, null,
			items.slice( 0, limit ).map( renderItem ),
			limit < items.length && sentinel( sentinelRef, sprintf( __( '%s more…' ), ( items.length - limit ).toLocaleString() ) )
		);
	}

	/* Progress row, modelled on the desktop app's: a 50-sample sparkline of
	 * Process (files being processed, blue) and Queue (items waiting to
	 * upload, orange) — the two lines the current desktop plots — one bar per upload
	 * stream with the batch's real upload progress and size, the run's
	 * entries bar, and an elapsed timer. Samples once a second. */
	/* Pop-out progress window (document picture-in-picture: Chrome, Edge, Brave, Firefox): a
	 * small always-on-top window showing the progress card. Beyond the
	 * convenience, it keeps a run at full speed after the user switches
	 * away: the tab's renderer stays visible through this window, so the
	 * browser leaves the process at normal priority and macOS keeps its
	 * image workers on the performance cores instead of parking the whole
	 * process on the efficiency cores, as it does for a background tab. */
	const PIP_SUPPORTED = 'documentPictureInPicture' in window;
	function copyStylesTo( doc ) {
		for ( const sheet of document.styleSheets ) {
			try {
				if ( sheet.href ) {
					const link = doc.createElement( 'link' );
					link.rel = 'stylesheet';
					link.href = sheet.href;
					doc.head.appendChild( link );
				} else {
					const style = doc.createElement( 'style' );
					style.textContent = [ ...sheet.cssRules ].map( ( rule ) => rule.cssText ).join( '\n' );
					doc.head.appendChild( style );
				}
			} catch ( e ) {
				// A cross-origin sheet's rules are not readable; nothing of ours is in it.
			}
		}
	}
	function useProgressPopOut( running ) {
		const [ pip, setPip ] = useState( null );
		const open = useCallback( async () => {
			if ( ! PIP_SUPPORTED || pip ) {
				return;
			}
			try {
				// 300 px fits one row of lane bars; each further row of three
				// (six lanes make two) needs 24 px more, or the clock and the
				// entry count fall below the window's edge.
				const laneRows = Math.max( 1, Math.ceil( uploadStreams() / 3 ) );
				const win = await window.documentPictureInPicture.requestWindow( { width: 480, height: 300 + ( laneRows - 1 ) * 24 } );
				copyStylesTo( win.document );
				win.document.title = __( 'Upload progress' );
				// The frame's bar is the browser's; a theme colour is the one
				// thing a page can offer it (Chrome picks white text on a dark one).
				const theme = win.document.createElement( 'meta' );
				theme.name = 'theme-color';
				theme.content = '#1e1e1e';
				win.document.head.appendChild( theme );
				win.document.body.style.margin = '0';
				win.document.body.style.background = '#f0f0f1';
				const mount = win.document.createElement( 'div' );
				mount.id = 'fpig-root';
				mount.className = 'fpig-pip';
				win.document.body.appendChild( mount );
				const root = createRoot( mount );
				root.render( h( Fragment, null,
					h( ProgressRow, { running: true } ),
					h( 'p', { className: 'fpig-pip-note' }, __( 'Keep this window on screen and the uploader tab open; it closes itself when the upload completes.' ) ) ) );
				win.addEventListener( 'pagehide', () => {
					root.unmount();
					setPip( null );
				} );
				setPip( win );
			} catch ( error ) {
				fpigLog( 1, 'pop-out failed: ' + ( ( error && error.message ) || error ) );
			}
		}, [ pip ] );
		const close = useCallback( () => {
			if ( pip ) {
				pip.close();
			}
		}, [ pip ] );
		// A run that was going has ended: the window has nothing left to
		// show. (Opened ahead of the run by the Start click, it must not be
		// closed by the moment before the run flag flips.)
		const wasRunning = useRef( false );
		useEffect( () => {
			if ( running ) {
				wasRunning.current = true;
			} else if ( wasRunning.current ) {
				wasRunning.current = false;
				if ( pip ) {
					pip.close();
				}
			}
		}, [ running, pip ] );
		return { popped: !! pip, open, close };
	}

	function ProgressRow( { running, onPopOut } ) {
		const [ , setTick ] = useState( 0 );
		// Chart hover: index of the sample under the pointer, for a tooltip.
		const [ hover, setHover ] = useState( null );
		// Last drawn state per slot, so a finished bar fades out at its final
		// width instead of snapping back to empty.
		const lastSlots = useRef( [] );
		useEffect( () => {
			if ( ! running ) {
				return undefined;
			}
			lastSlots.current = [];
			// Two cards can exist for a moment (page + pop-out); the newest
			// owns the listener and the sampler so samples are not doubled.
			const mine = () => setTick( ( t ) => t + 1 );
			progressListener = mine;
			progressSamplerOwner = mine;
			const id = setInterval( () => {
				if ( progressSamplerOwner !== mine ) {
					return;
				}
				const qBytes = queuedChunkBytes();
				const cap = Math.max( 1, effectiveBatchBytes() * 2 );
				progressSamples.push( {
					p: procBusy,
					q: Math.min( PROGRESS_CHART_MAX, PROGRESS_CHART_MAX * qBytes / cap ),
					qMB: qBytes / 1048576,
					qItems: wireQueue.reduce( ( n, e ) => n + ( 'item' === e.kind ? 1 : 0 ), 0 ),
				} );
				if ( progressSamples.length > PROGRESS_SAMPLES ) {
					progressSamples.shift();
				}
				setTick( ( t ) => t + 1 );
			}, 1000 );
			return () => {
				clearInterval( id );
				if ( progressListener === mine ) {
					progressListener = null;
				}
			};
		}, [ running ] );
		if ( ! running ) {
			return null; // Overlaid on the settings, so nothing to reserve.
		}
		if ( ! runStats ) {
			// Start was clicked and the run is getting under way: say which
			// step it is on, so the click is seen to have landed.
			return startPhase ? h( 'div', { className: 'fpig-progress fpig-progress--starting', role: 'status', 'aria-label': __( 'Upload progress' ) },
				h( 'p', { className: 'fpig-eyebrow fpig-progress-title' }, h( 'span', null, __( 'Upload progress' ) ) ),
				h( 'p', { className: 'fpig-progress-text' }, h( 'span', { className: 'fpig-start-spinner', 'aria-hidden': 'true' } ), startPhase + '…' ) ) : null;
		}
		const idle = false;
		// Each line auto-scales to the highest value in its window, so both
		// use the chart's full height whatever the numbers are; the tooltip
		// carries the actual values.
		const line = ( key, color ) => {
			if ( idle || progressSamples.length < 2 ) {
				return null;
			}
			const max = Math.max( 1e-6, ...progressSamples.map( ( sample ) => sample[ key ] || 0 ) );
			return h( 'polyline', {
				key,
				points: progressSamples.map( ( sample, i ) =>
					`${ ( 100 * i / ( PROGRESS_SAMPLES - 1 ) ).toFixed( 1 ) },${ ( 39 - 37 * ( sample[ key ] || 0 ) / max ).toFixed( 1 ) }` ).join( ' ' ),
				fill: 'none', stroke: color, strokeWidth: 1.5, vectorEffect: 'non-scaling-stroke',
			} );
		};
		const streams = idle ? [] : [ ...streamProgress.values() ];
		const nowMs = performance.now();
		const slots = Math.max( uploadStreams(), ...streams.filter( ( e ) => ! e.done ).map( ( e ) => e.slot + 1 ) );
		const done = idle ? 0 : runStats.files + runStats.errors;
		const total = idle ? 0 : runStats.total || 0;
		const elapsed = idle ? 0 : Math.max( 0, Math.floor( ( Date.now() - runStats.startedAt ) / 1000 ) );
		const two = ( n ) => String( n ).padStart( 2, '0' );
		const timer = `${ two( Math.floor( elapsed / 3600 ) ) }:${ two( Math.floor( ( elapsed % 3600 ) / 60 ) ) }:${ two( elapsed % 60 ) }`;
		// Amber (is-throttle-paused) is reserved for the scheduled "pause
		// every N seconds" quiet period. The Server-IO / files-per-second
		// hold is a different thing: the lane bar just stays up (held at
		// 100% with its barber-pole "waiting" stripe) and the text below
		// says what it is pacing to — no amber.
		const holding = throttleHolds > 0;
		// Name whichever limits are in force — Server-IO, files-per-second, or
		// both — so the holding title matches what is actually pacing the run.
		const holdRate = parseFloat( advancedConfig.maxRateMBps ) || 0;
		const holdFps = parseInt( advancedConfig.maxFilesPerSec, 10 ) || 0;
		const holdMsg = holdRate && holdFps
			? sprintf( __( 'Holding to stay under %1$s MB/s · %2$s files/s…' ), holdRate, holdFps )
			: holdRate
				? sprintf( __( 'Holding to stay under %s MB/s…' ), holdRate )
				: holdFps
					? sprintf( __( 'Holding to stay under %s files/s…' ), holdFps )
					: __( 'Holding to pace the upload…' );
		return h( 'div', { className: 'fpig-progress' + ( throttlePaused ? ' is-throttle-paused' : '' ) + ( loginPauseReason ? ' has-note' : '' ), role: 'status', 'aria-label': __( 'Upload progress' ) },
			// The pop-out is often the only thing in view (another desktop, another
			// app): a hold that needs the user reads here, not just in the run bar.
			loginPauseReason && h( 'div', { className: 'fpig-progress-note--warn' },
				h( 'span', null, loginPauseReason ),
				runControl.onResume && h( Button, { variant: 'secondary', size: 'small', className: 'fpig-progress-resume', onClick: () => runControl.onResume() }, __( 'Resume' ) ) ),
			h( 'p', { className: 'fpig-eyebrow fpig-progress-title' },
				h( 'span', null, __( 'Upload progress' ) ),
				onPopOut && PIP_SUPPORTED && h( Button, { variant: 'tertiary', size: 'small', className: 'fpig-popout-btn', onClick: onPopOut, label: __( 'Pop out into a small always-on-top window; keeps the run at full speed while you work elsewhere' ), showTooltip: false }, __( 'Pop out' ) )
			),
			// Amber reminder under the title while a throttle wait is holding:
			// the run is slow on purpose, because a limit was set. Distinct
			// from the scheduled-pause bar amber — this is a text note only.
			holding && h( 'p', { className: 'fpig-hold-note' }, holdMsg ),
			h( 'div', { className: 'fpig-chart-wrap' },
				h( 'svg', {
					className: 'fpig-progress-chart', viewBox: '0 0 100 40', preserveAspectRatio: 'none',
					onMouseMove: ( e ) => {
						const rect = e.currentTarget.getBoundingClientRect();
						const i = Math.max( 0, Math.min( PROGRESS_SAMPLES - 1, Math.round( ( e.clientX - rect.left ) / rect.width * ( PROGRESS_SAMPLES - 1 ) ) ) );
						setHover( { i, x: e.clientX - rect.left, right: e.clientX - rect.left > rect.width * 0.6 } );
					},
					onMouseLeave: () => setHover( null ),
				},
					line( 'qMB', '#ff6724' ), line( 'p', '#27338d' ),
					hover && h( 'line', { x1: ( 100 * hover.i / ( PROGRESS_SAMPLES - 1 ) ).toFixed( 1 ), x2: ( 100 * hover.i / ( PROGRESS_SAMPLES - 1 ) ).toFixed( 1 ), y1: 0, y2: 40, stroke: '#8a94a0', strokeWidth: 1, vectorEffect: 'non-scaling-stroke', strokeDasharray: '3 2' } ) ),
				hover && progressSamples[ hover.i ] && h( 'div', {
					className: 'fpig-chart-tip' + ( hover.right ? ' is-left' : '' ),
					style: { left: hover.x + 'px' },
				},
					h( 'div', { className: 'fpig-chart-tip-when' }, sprintf( __( '%ds ago' ), PROGRESS_SAMPLES - 1 - hover.i ) ),
					h( 'div', null, h( 'i', { style: { background: '#27338d' } } ), __( 'Process' ), ' ', h( 'b', null, progressSamples[ hover.i ].p ) ),
					h( 'div', null, h( 'i', { style: { background: '#ff6724' } } ), __( 'Queue' ), ' ',
						h( 'b', null, sprintf( __( '%1$s MB · %2$d entries' ), ( progressSamples[ hover.i ].qMB || 0 ).toFixed( 1 ), progressSamples[ hover.i ].qItems || 0 ) ) ) ) ),
			h( 'div', { className: 'fpig-progress-legend' },
				h( 'span', null, h( 'i', { className: 'fpig-legend-process' } ), __( 'Process' ) ),
				h( 'span', null, h( 'i', { className: 'fpig-legend-queue' } ), __( 'Queue' ) ) ),
			// One bar per lane, three to a row: six lanes make two rows.
			h( 'div', { className: 'fpig-progress-streams', style: { gridTemplateColumns: `repeat(${ Math.min( 3, Math.max( 1, slots ) ) }, 1fr)` } },
				Array.from( { length: slots }, ( _, i ) => {
					// A finished batch keeps the slot (fading, at its final
					// width) until STREAM_FADE_MS has passed; a new batch that
					// already took the slot waits, unseen, until then.
					const fading = streams.find( ( e ) => e.slot === i && e.done && nowMs - e.doneAt < STREAM_FADE_MS );
					const live = streams.find( ( e ) => e.slot === i && ! e.done );
					const stream = fading || live;
					const active = !! stream && ! stream.done;
					// A different batch than last time: draw its width without
					// animating from the previous batch's final width.
					const switched = stream && lastSlots.current[ i ] && lastSlots.current[ i ].id !== stream.id;
					if ( stream ) {
						// Body fully sent: the batch is now waiting for the
						// server to file its entries, so say so rather than
						// leaving a full bar sitting there.
						const waiting = stream.total > 0 && stream.loaded >= stream.total;
						lastSlots.current[ i ] = {
							id: stream.id,
							pct: stream.total ? Math.round( 100 * stream.loaded / stream.total ) : 0,
							label: '↑' + mb( stream.total ) + ' MB',
							waiting,
						};
					}
					const shown = lastSlots.current[ i ] || { pct: 0, label: '\u00a0', waiting: false };
					// Slots are fixed by index and fade in/out as batches come
					// and go, like the desktop's two uploader bars; a finished
					// bar keeps its last width while it fades.
					return h( 'div', { key: i, className: 'fpig-stream' + ( active ? ' is-active' : '' ) + ( active && shown.waiting ? ' is-waiting' : '' ) + ( switched ? ' no-anim' : '' ) },
						h( 'div', { className: 'fpig-bar' }, h( 'div', { className: 'fpig-bar-fill', style: { width: shown.pct + '%' } } ) ),
						h( 'span', { className: 'fpig-stream-size' }, shown.label ) );
				} ) ),
			h( 'div', { className: 'fpig-bar fpig-bar--main' },
				h( 'div', { className: 'fpig-bar-fill', style: { width: ( total ? Math.min( 100, Math.round( 100 * done / total ) ) : 0 ) + '%' } } ) ),
			h( 'p', { className: 'fpig-progress-text' },
				sprintf( __( 'Uploaded %1$s of %2$s entries' ), done.toLocaleString(), total.toLocaleString() ),
				h( 'span', { className: 'fpig-progress-timer' }, timer ) )
		);
	}

	/* File-type icon from WordPress's own Dashicons (wp-admin loads them):
	 * shown before the name until an entry has a thumbnail, and always for
	 * non-images. Same idea as the desktop's per-type icons, core's look. */
	function typeIcon( name, type ) {
		const ext = ( String( name ).split( '.' ).pop() || '' ).toLowerCase();
		const mime = String( type || '' );
		if ( mime.startsWith( 'image/' ) ) {
			return 'dashicons-format-image';
		}
		if ( mime.startsWith( 'video/' ) ) {
			return 'dashicons-format-video';
		}
		if ( mime.startsWith( 'audio/' ) ) {
			return 'dashicons-format-audio';
		}
		if ( 'application/pdf' === mime || 'pdf' === ext ) {
			return 'dashicons-pdf';
		}
		if ( /^(zip|rar|7z|gz|tgz|tar|bz2)$/.test( ext ) ) {
			return 'dashicons-media-archive';
		}
		if ( /^(xls|xlsx|csv|ods|numbers)$/.test( ext ) ) {
			return 'dashicons-media-spreadsheet';
		}
		if ( /^(ppt|pptx|odp|key)$/.test( ext ) ) {
			return 'dashicons-media-interactive';
		}
		if ( /^(doc|docx|odt|rtf|pages)$/.test( ext ) ) {
			return 'dashicons-media-document';
		}
		if ( /^(js|css|html|htm|php|json|xml|svg|ts)$/.test( ext ) ) {
			return 'dashicons-media-code';
		}
		if ( mime.startsWith( 'text/' ) || /^(txt|md)$/.test( ext ) ) {
			return 'dashicons-media-text';
		}
		return 'dashicons-media-default';
	}

	const PENDING_STATUSES = new Set( [ 'queued', 'working', 'held', 'batched', 'uploading' ] );

	/** One results row; memoized so untouched rows skip re-render. */
	/* A long name is cut in the middle, never at the end: the tail is where
	 * WordPress's copy suffix and the extension live, which is what tells
	 * "guide-converted-1.docx" from "guide-converted-2.docx". */
	function FileName( { name } ) {
		const TAIL = 16;
		if ( name.length <= TAIL + 6 ) {
			return h( 'span', { className: 'fpig-name' }, name );
		}
		return h( 'span', { className: 'fpig-name' },
			h( 'span', { className: 'fpig-name-head' }, name.slice( 0, name.length - TAIL ) ),
			h( 'span', { className: 'fpig-name-tail' }, name.slice( -TAIL ) ) );
	}

	const ResultRow = memo( function ResultRow( { row, statusLabel, onRemove } ) {
		const label = h( FileName, { name: row.name } );
		return h( 'tr', null,
			h( 'td', { className: 'fpig-cell-file' },
				! row.thumb && h( 'span', { className: 'dashicons fpig-row-icon ' + typeIcon( row.name, row.type ), 'aria-hidden': 'true' } ),
				row.thumb && ( row.url
				? h( 'a', { href: row.url, target: '_blank', rel: 'noreferrer' },
					h( 'img', { className: 'fpig-row-thumb', src: row.thumb, alt: '', loading: 'lazy', decoding: 'async' } ) )
				: h( 'img', { className: 'fpig-row-thumb', src: row.thumb, alt: '', loading: 'lazy', decoding: 'async' } ) ),
				row.editUrl ? h( 'a', { href: row.editUrl, target: '_blank', rel: 'noreferrer' }, label ) : label ),
			h( 'td', null, h( 'span', { className: 'fpig-pill fpig-pill--' + row.status }, statusLabel ) ),
			h( 'td', { className: 'fpig-cell-detail' },
				// In-progress steps (converting, sizes, batching, upload %)
				// are noise in the list: one word until the entry completes.
				// Failures, retries and stops keep their message.
				PENDING_STATUSES.has( row.status )
					? __( 'Pending' )
					: row.lines
					? row.lines.map( ( line, i ) => 'string' === typeof line
						? h( 'div', { key: i }, line )
						: h( 'div', { key: i }, line.label,
							line.href ? h( 'a', { href: line.href, target: '_blank', rel: 'noreferrer' }, line.text ) : line.text ) )
					: row.detail,
				onRemove && h( Button, {
					className: 'fpig-row-remove',
					variant: 'tertiary',
					size: 'small',
					label: __( 'Remove' ),
					showTooltip: false,
					onClick: () => onRemove( row.readyId ),
				}, '×' ) )
		);
	} );

	const rootEl = document.getElementById( 'fpig-root' );
	if ( rootEl ) {
		createRoot( rootEl ).render( h( App ) );
	}
} )();
