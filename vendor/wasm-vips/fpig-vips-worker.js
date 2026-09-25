/**
 * Flying Pigs (Client Side Uploader) vips worker (module worker).
 *
 * Wraps the bundled wasm-vips build (same libvips engine WordPress core
 * embeds, but with the raw Image API) behind a small RPC protocol:
 *
 *   postMessage({ id, op, args })  →  { id, result } | { id, error }
 *
 * Ops:
 *   resize    { buffer, type, resize:{width,height,crop}, options }
 *   convert   { buffer, inputType, outputType, options }   // e.g. PNG→JPG,
 *             options.background flattens alpha onto [r,g,b]
 *   watermark { buffer, type, overlay, options:{ scale, margin, gravity, opacity } }
 *   rotate    { buffer, type }                              // EXIF autorotate
 *
 * Save options honored per format: quality (0–1), interlaced (progressive
 * JPEG/PNG), effort (WebP/AVIF encoder effort), lossless (WebP/AVIF),
 * stripMeta (keeps ICC), background (flatten color when alpha → opaque).
 *
 * Requires SharedArrayBuffer (cross-origin isolated page), like core's build.
 */

let vipsPromise = null;

function getVips() {
	if ( ! vipsPromise ) {
		// The page's blob prelude says where the engine lives: the wasm-vips
		// module, served by the plugin's PHP with the isolation headers this
		// script also carries (WebKit refuses a worker module without them),
		// and the static folder with the wasm files. Loaded from its folder
		// directly (diagnostics), the siblings are the fallback. The import
		// is dynamic so that it runs after the prelude's assignments, which
		// a static import would hoist above.
		const vipsUrl = self.fpigVipsModuleUrl || new URL( './vips-es6.js', import.meta.url ).href;
		const baseUrl = self.fpigVipsBaseUrl || new URL( './', import.meta.url ).href;
		vipsPromise = import( vipsUrl ).then( ( mod ) => mod.default( {
			// Heap override from the page (diagnostics / tests); the build needs
			// its full 1GB, unset means the build's own figure.
			...( self.fpigVipsHeap > 0 ? { INITIAL_MEMORY: self.fpigVipsHeap } : {} ),
			// vips-heif.wasm sits next to vips.wasm; enables HEIC/HEIF decode.
			dynamicLibraries: [ 'vips-heif.wasm' ],
			// The page hands the wasm files over as blobs (fetched once); a
			// worker loaded on its own falls back to the files beside it.
			locateFile: ( fileName ) => ( self.fpigVipsFiles && self.fpigVipsFiles[ fileName ] ) || new URL( fileName, baseUrl ).href,
			// libvips thread workers start from a blob that imports the real
			// module. A worker script fetched straight from the server must
			// carry a Cross-Origin-Embedder-Policy header to run inside this
			// cross-origin-isolated page, and hosts that serve .js statically
			// (nginx with an expires rule) drop it: Chrome then refuses the
			// worker with a bare error event. A blob inherits the page's
			// policy, so this works on any host that serves the files at all.
			mainScriptUrlOrBlob: new Blob( [ 'import ' + JSON.stringify( vipsUrl ) + ';' ], { type: 'text/javascript' } ),
		} ) ).then( ( vips ) => {
			// A couple of libvips threads per worker; the app runs several of
			// these workers in a pool, so total parallelism is pool × this.
			try {
				vips.concurrency( 2 );
			} catch ( e ) {
				// Older builds without a setter keep their default.
			}
			// libvips caches recent operations (decoded images included) to
			// speed up repeats. Nothing repeats here, wasm memory never
			// shrinks, and each worker's 1GB heap is shared with the page's
			// renderer: measured locally, 24 large images took the tab from
			// 0.6GB to 3.3GB with the cache on. Core's worker turns it off
			// too (Cache.max(0)).
			try {
				vips.Cache.max( 0 );
				vips.Cache.maxMem( 0 );
				vips.Cache.maxFiles( 0 );
			} catch ( e ) {
				// Older builds without the Cache namespace keep their default.
			}
			return vips;
		} ).catch( ( error ) => {
			// The engine did not come up (on iPadOS/iOS usually the 1GB heap:
			// "could not allocate memory"). Forget the attempt so a later call
			// can try again, and mark the error as a boot failure so the page
			// can switch this device to server-side sizes.
			vipsPromise = null;
			const boot = new Error( String( ( error && error.message ) || error ) );
			boot.fpigBoot = true;
			throw boot;
		} );
	}
	return vipsPromise;
}

function extFor( type ) {
	const ext = String( type ).split( '/' )[ 1 ] || 'jpeg';
	return 'jpg' === ext ? 'jpeg' : ext;
}

/* Colour: every output is written in sRGB with no embedded profile. A source
 * that carries a profile (an sRGB one is 3 KB — half of a 100×100 thumbnail;
 * Display P3 from an iPhone, Adobe RGB from a camera) is converted to sRGB
 * first, so wide-gamut colours come out right, then the profile is dropped:
 * browsers treat an untagged image as sRGB anyway. Squoosh and ImageOptim do
 * the same. With "Remove metadata" off (stripMeta false) the profile is kept,
 * as everything else is then. */
function toSrgb( vips, image, options = {} ) {
	if ( options.stripMeta === false ) {
		return image;
	}
	let hasProfile = false;
	try {
		hasProfile = 0 !== image.getTypeof( 'icc-profile-data' );
	} catch ( e ) {
		hasProfile = false;
	}
	if ( ! hasProfile ) {
		return image;
	}
	try {
		const out = image.iccTransform( 'srgb', { embedded: true } );
		image.delete();
		return out;
	} catch ( e ) {
		// A broken or unreadable profile: leave the pixels as they are; the
		// profile is still dropped on save.
		return image;
	}
}

/* AI data mining: the IPTC "Data Mining" rights statement (IPTC Photo
 * Metadata Standard 2023.1, PLUS vocabulary) as an XMP packet, written into
 * every file the engine saves. With "Remove metadata" on it is the only
 * metadata that travels; off, it is merged into the source's own packet. */
const PLUS_NS = 'http://ns.useplus.org/ldf/xmp/1.0/';
const PLUS_VOCAB = 'http://ns.useplus.org/ldf/vocab/';
const DATA_MINING = {
	prohibited: 'DMI-PROHIBITED',
	'prohibited-except-search': 'DMI-PROHIBITED-EXCEPTSEARCHENGINEINDEXING',
	allowed: 'DMI-ALLOWED',
};
/* A metadata blob comes back as a view on the engine's (shared) wasm memory,
 * which TextDecoder refuses; copy it out first. */
function blobToString( blob ) {
	if ( 'string' === typeof blob ) {
		return blob;
	}
	const view = ArrayBuffer.isView( blob ) ? blob : new Uint8Array( blob );
	return new TextDecoder().decode( new Uint8Array( view ) );
}
function dataMiningDescription( uri ) {
	return '<rdf:Description rdf:about="" xmlns:plus="' + PLUS_NS + '"><plus:DataMining>' + uri + '</plus:DataMining></rdf:Description>';
}
function applyDataMining( image, options = {} ) {
	const code = DATA_MINING[ options.dataMining ];
	if ( ! code ) {
		return image;
	}
	const uri = PLUS_VOCAB + code;
	let packet = '<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>' +
		'<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
		dataMiningDescription( uri ) +
		'</rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
	if ( options.stripMeta === false && 0 !== image.getTypeof( 'xmp-data' ) ) {
		try {
			const existing = blobToString( image.getBlob( 'xmp-data' ) );
			if ( /<plus:DataMining>/.test( existing ) ) {
				packet = existing.replace( /<plus:DataMining>[^<]*<\/plus:DataMining>/, '<plus:DataMining>' + uri + '</plus:DataMining>' );
			} else if ( /plus:DataMining="/.test( existing ) ) {
				packet = existing.replace( /plus:DataMining="[^"]*"/, 'plus:DataMining="' + uri + '"' );
			} else if ( existing.includes( '</rdf:RDF>' ) ) {
				packet = existing.replace( '</rdf:RDF>', dataMiningDescription( uri ) + '</rdf:RDF>' );
			}
		} catch ( e ) {
			// Unreadable packet: ours replaces it.
			console.warn( 'fpig: could not merge the source XMP packet', e );
		}
	}
	const out = image.copy();
	out.setBlob( 'xmp-data', new TextEncoder().encode( packet ) );
	image.delete();
	return out;
}

/* The bundled PNG saver writes no XMP, so the packet goes in by hand as an
 * iTXt chunk ("XML:com.adobe.xmp", the standard PNG carrier), right after
 * IHDR; any XMP chunk already in the buffer is replaced. */
let crcTable = null;
function crc32( bytes ) {
	if ( ! crcTable ) {
		crcTable = new Uint32Array( 256 );
		for ( let n = 0; n < 256; n++ ) {
			let c = n;
			for ( let k = 0; k < 8; k++ ) {
				c = c & 1 ? 0xedb88320 ^ ( c >>> 1 ) : c >>> 1;
			}
			crcTable[ n ] = c >>> 0;
		}
	}
	let crc = 0xffffffff;
	for ( let i = 0; i < bytes.length; i++ ) {
		crc = crcTable[ ( crc ^ bytes[ i ] ) & 0xff ] ^ ( crc >>> 8 );
	}
	return ( crc ^ 0xffffffff ) >>> 0;
}
const PNG_XMP_KEYWORD = 'XML:com.adobe.xmp';
function pngWithXmp( png, packet ) {
	const sig = [ 137, 80, 78, 71, 13, 10, 26, 10 ];
	if ( png.length < 8 || sig.some( ( b, i ) => png[ i ] !== b ) ) {
		return png;
	}
	const enc = new TextEncoder();
	// iTXt: keyword\0 compressionFlag(0) compressionMethod(0) languageTag\0 translatedKeyword\0 text
	const data = new Uint8Array( PNG_XMP_KEYWORD.length + 1 + 2 + 1 + 1 + packet.length );
	data.set( enc.encode( PNG_XMP_KEYWORD ), 0 );
	data.set( packet, PNG_XMP_KEYWORD.length + 5 );
	const typeAndData = new Uint8Array( 4 + data.length );
	typeAndData.set( enc.encode( 'iTXt' ), 0 );
	typeAndData.set( data, 4 );
	const chunk = new Uint8Array( 12 + data.length );
	new DataView( chunk.buffer ).setUint32( 0, data.length );
	chunk.set( typeAndData, 4 );
	new DataView( chunk.buffer ).setUint32( 8 + data.length, crc32( typeAndData ) );

	const view = new DataView( png.buffer, png.byteOffset, png.byteLength );
	const parts = [ png.subarray( 0, 8 ) ];
	let pos = 8;
	let placed = false;
	while ( pos + 12 <= png.length ) {
		const len = view.getUint32( pos );
		const type = String.fromCharCode( png[ pos + 4 ], png[ pos + 5 ], png[ pos + 6 ], png[ pos + 7 ] );
		const end = pos + 12 + len;
		const isXmp = 'iTXt' === type && PNG_XMP_KEYWORD === new TextDecoder().decode( png.subarray( pos + 8, pos + 8 + PNG_XMP_KEYWORD.length ) );
		if ( ! isXmp ) {
			parts.push( png.subarray( pos, end ) );
		}
		if ( 'IHDR' === type && ! placed ) {
			parts.push( chunk );
			placed = true;
		}
		pos = end;
	}
	if ( ! placed ) {
		return png;
	}
	const out = new Uint8Array( parts.reduce( ( n, p ) => n + p.length, 0 ) );
	let o = 0;
	for ( const part of parts ) {
		out.set( part, o );
		o += part.length;
	}
	return out;
}
function finishSave( type, out, image, options = {} ) {
	if ( 'image/png' === type && DATA_MINING[ options.dataMining ] && 0 !== image.getTypeof( 'xmp-data' ) ) {
		return pngWithXmp( out, image.getBlob( 'xmp-data' ) );
	}
	return out;
}

function buildSaveOptions( type, options = {} ) {
	const save = {
		// Everything is sRGB by now (toSrgb), so no profile needs to travel;
		// "Remove metadata" off keeps all of it, profile included.
		keep: options.stripMeta === false ? 'all' : ( DATA_MINING[ options.dataMining ] ? 'xmp' : 'none' ),
	};

	const quality = 'number' === typeof options.quality ? Math.round( options.quality * 100 ) : 82;

	switch ( type ) {
		case 'image/jpeg':
			save.Q = quality;
			if ( options.interlaced ) {
				save.interlace = true;
			}
			// The bundled libjpeg is mozjpeg, so the desktop app's encoder
			// tuning (sharp's `mozjpeg: true`) is available here. Measured on
			// 24 photos (15.07MB in, Q82): stock 7.31MB; quant table 3 +
			// optimised coding + deringing 6.38MB at the same speed; adding
			// trellis quantisation 5.58MB for ~35% more encode time; adding
			// optimised progressive scans as well 5.46MB for another ~40%.
			// Trellis is kept, scan optimisation is not: nearly all of the
			// saving for a third of the extra time.
			save.trellis_quant = true;
			save.overshoot_deringing = true;
			save.optimize_coding = true;
			save.quant_table = 3;
			break;
		case 'image/png':
			if ( options.interlaced ) {
				save.interlace = true;
			}
			// PNG is always lossless; "lossless" here means no palette squash.
			if ( ! options.lossless ) {
				save.palette = true;
				save.Q = quality;
			}
			break;
		case 'image/webp':
			save.Q = quality;
			if ( options.lossless ) {
				save.lossless = true;
			}
			if ( 'number' === typeof options.effort ) {
				save.effort = options.effort;
			}
			break;
		case 'image/avif':
			save.Q = quality;
			save.effort = 'number' === typeof options.effort ? options.effort : 2;
			if ( options.lossless ) {
				save.lossless = true;
			}
			break;
		case 'image/gif':
			break;
		default:
			save.Q = quality;
	}

	return save;
}

/**
 * Flatten alpha onto a background color when saving to a format without
 * transparency (or when the caller explicitly requests it).
 */
function maybeFlatten( vips, image, outputType, options ) {
	const wantsFlatten = Array.isArray( options.background ) || 'image/jpeg' === outputType;
	if ( ! wantsFlatten || ! image.hasAlpha() ) {
		return image;
	}
	const background = Array.isArray( options.background ) ? options.background : [ 255, 255, 255 ];
	const flat = image.flatten( { background } );
	image.delete();
	return flat;
}

const ops = {
	/* The page's engine probe: boots libvips (the 1GB heap and all) and
	 * answers; a boot failure comes back flagged as one. */
	async ping() {
		await getVips();
		return { result: { ok: true } };
	},
	async resize( { buffer, type, resize, options = {} } ) {
		const vips = await getVips();
		// options.outputType writes the result in another format than the
		// source (a JPEG resized straight to WebP): one decode and one encode
		// per size, instead of a JPEG size that is then decoded again and
		// re-encoded by a convert call.
		const outputType = options.outputType || type;
		const src = vips.Image.newFromBuffer( buffer );
		const origW = src.width;
		const origH = src.pageHeight;

		let image;
		if ( ! resize.width && ! resize.height ) {
			// No cap: same pixels, re-encoded (and rotated upright unless
			// told not to). Going through thumbnail here would fit the raw
			// raster into its own oriented box, shrinking a sideways photo.
			image = options.noRotate ? src : src.autorot();
			if ( image !== src ) {
				src.delete();
			}
		} else {
			const targetW = resize.width || Math.round( ( origW / origH ) * ( resize.height || origH ) );
			const thumbOptions = {
				size: vips.Size.down,
				height: resize.height || Math.round( ( origH / origW ) * targetW ),
			};
			if ( true === resize.crop ) {
				thumbOptions.crop = options.smartCrop ? vips.Interesting.attention : vips.Interesting.centre;
			}
			if ( options.noRotate ) {
				thumbOptions.no_rotate = true;
			}
			src.delete();

			// thumbnailBuffer decodes with shrink-on-load and applies EXIF
			// autorotation, same fast path core's wrapper uses.
			image = vips.Image.thumbnailBuffer( buffer, targetW, thumbOptions );
		}
		image = maybeFlatten( vips, image, outputType, options );
		image = toSrgb( vips, image, options );
		image = applyDataMining( image, options );

		const out = finishSave( outputType, image.writeToBuffer( '.' + extFor( outputType ), buildSaveOptions( outputType, options ) ), image, options );
		const result = {
			buffer: out.buffer,
			width: image.width,
			height: image.pageHeight,
			originalWidth: origW,
			originalHeight: origH,
		};
		image.delete();
		return { result, transfer: [ result.buffer ] };
	},

	async convert( { buffer, inputType, outputType, options = {} } ) {
		const vips = await getVips();
		let image = vips.Image.newFromBuffer( buffer );
		// PNG→JPG "non-transparent only" mode: leave alpha images alone.
		if ( options.skipIfAlpha && image.hasAlpha() ) {
			image.delete();
			return { result: { skipped: true } };
		}
		image = maybeFlatten( vips, image, outputType, options );
		image = toSrgb( vips, image, options );
		image = applyDataMining( image, options );

		const out = finishSave( outputType, image.writeToBuffer( '.' + extFor( outputType ), buildSaveOptions( outputType, options ) ), image, options );
		const result = { buffer: out.buffer, width: image.width, height: image.pageHeight };
		image.delete();
		return { result, transfer: [ result.buffer ] };
	},

	async watermark( { buffer, type, overlay, options = {} } ) {
		const vips = await getVips();
		let base = vips.Image.newFromBuffer( buffer );
		let mark = vips.Image.newFromBuffer( overlay );

		// Scale the watermark to a fraction of the base width (default 25%).
		const scale = options.scale || 0.25;
		const targetW = Math.max( 1, Math.round( base.width * scale ) );
		if ( mark.width !== targetW ) {
			const resized = mark.resize( targetW / mark.width );
			mark.delete();
			mark = resized;
		}

		if ( ! mark.hasAlpha() ) {
			const withAlpha = mark.bandjoin( 255 );
			mark.delete();
			mark = withAlpha;
		}

		if ( 'number' === typeof options.opacity && options.opacity < 1 ) {
			const bands = mark.bands;
			const mult = new Array( bands ).fill( 1 );
			mult[ bands - 1 ] = options.opacity;
			const faded = mark.multiply( mult );
			mark.delete();
			mark = faded;
		}

		const margin = 'number' === typeof options.margin ? options.margin : 16;
		const gravity = options.gravity || 'south-east';
		// Each axis on its own: an edge named in the gravity pins that axis
		// to the margin; an axis it does not name is centred, so west/east
		// sit mid-height, north/south mid-width, and centre is both.
		let x = Math.round( ( base.width - mark.width ) / 2 );
		let y = Math.round( ( base.pageHeight - mark.pageHeight ) / 2 );
		if ( gravity.includes( 'west' ) ) {
			x = margin;
		} else if ( gravity.includes( 'east' ) ) {
			x = base.width - mark.width - margin;
		}
		if ( gravity.includes( 'north' ) ) {
			y = margin;
		} else if ( gravity.includes( 'south' ) ) {
			y = base.pageHeight - mark.pageHeight - margin;
		}

		const composed = base.composite2( mark, vips.BlendMode.over, { x, y } );
		base.delete();
		mark.delete();

		let image = maybeFlatten( vips, composed, type, options );
		image = toSrgb( vips, image, options );
		image = applyDataMining( image, options );
		const out = finishSave( type, image.writeToBuffer( '.' + extFor( type ), buildSaveOptions( type, options ) ), image, options );
		const result = { buffer: out.buffer, width: image.width, height: image.pageHeight };
		image.delete();
		return { result, transfer: [ result.buffer ] };
	},

	async rotate( { buffer, type, options = {} } ) {
		const vips = await getVips();
		const src = vips.Image.newFromBuffer( buffer );
		let image = src.autorot();
		src.delete();
		image = toSrgb( vips, image, options );
		image = applyDataMining( image, options );
		const out = finishSave( type, image.writeToBuffer( '.' + extFor( type ), buildSaveOptions( type, options ) ), image, options );
		const result = { buffer: out.buffer, width: image.width, height: image.pageHeight };
		image.delete();
		return { result, transfer: [ result.buffer ] };
	},
};

self.onmessage = async ( { data } ) => {
	const { id, op, args } = data || {};
	if ( ! ops[ op ] ) {
		self.postMessage( { id, error: 'Unknown op: ' + op } );
		return;
	}
	try {
		const { result, transfer } = await ops[ op ]( args );
		self.postMessage( { id, result }, transfer || [] );
	} catch ( error ) {
		self.postMessage( { id, error: String( ( error && error.message ) || error ), boot: !! ( error && error.fpigBoot ) } );
	}
};
