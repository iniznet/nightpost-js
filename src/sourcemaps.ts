/**
 * Source map upload for the Nightpost monitor (R2-4/R2-5).
 *
 * One POST per asset per release to `/ingest/{project}/sourcemaps`, authenticated
 * with the project's ingest key and carrying a gzipped JSON envelope:
 *
 *   { "release": "v1.2.3", "filename": "/assets/app.js", "map": { ...v3... } }
 *
 * The contract is `WIRE_SPEC.md` in the monitor repo and its frozen vector is
 * `testdata/wire/11-sourcemap-upload.json`. Both sides normalise the filename the
 * same way, so the frame `assets/app.js:10:5` finds the map uploaded for
 * `<urlPrefix>/assets/app.js`.
 *
 * This module is Node-only (node:fs, node:zlib) and deliberately exported from a
 * SUBPATH rather than the package root: a browser bundle must never import it.
 */

import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { gzipSync } from 'node:zlib';

/** What one upload needs. Every field but `urlPrefix` and `deleteAfterUpload` is required. */
export interface UploadSourceMapsOptions {
	/** Monitor origin, e.g. `https://monitor.example`. A trailing slash is tolerated. */
	endpoint: string;
	/** Project key the map belongs to. */
	project: string;
	/** The project's ingest key, sent as `X-Monitor-Key`. */
	key: string;
	/** Build identifier; it must equal the `release` the error events carry. */
	release: string;
	/** Directory to walk for `.map` files (the build output). */
	dir: string;
	/** URL prefix prepended to every filename, e.g. `/static`. */
	urlPrefix?: string;
	/** Delete each `.map` after its own upload answered 2xx. */
	deleteAfterUpload?: boolean;
}

/** One map that was discovered and either uploaded or refused. */
export interface SourceMapFile {
	/** Normalised name the monitor stores the map under. */
	filename: string;
	/** Path on disk, absolute. */
	path: string;
	/** Uncompressed size of the map document, in bytes. */
	bytes?: number;
	/** Why this file was refused, when it was not a valid v3 map. */
	error?: string;
}

/** The result of one run: nothing throws for a single refused file. */
export interface UploadSourceMapsResult {
	uploaded: SourceMapFile[];
	failed: SourceMapFile[];
}

/** Refuse a run whose configuration cannot produce a legal request. */
function requireOption(name: string, value: string | undefined): string {
	const trimmed = (value ?? '').trim();
	if (!trimmed) {
		throw new Error(`uploadSourceMaps: ${name} is required`);
	}
	return trimmed;
}

/**
 * Normalise a filename the way the monitor does: no leading slash, no query, no
 * fragment, no traversal. The uploader and the reader must agree byte-for-byte or
 * a map is stored under a key no frame can name.
 */
export function normalizeFilename(raw: string): string {
	let name = raw.trim();
	const cut = name.search(/[?#]/);
	if (cut >= 0) {
		name = name.slice(0, cut);
	}
	name = name.replace(/^\/+/, '');
	const parts: string[] = [];
	for (const part of name.split('/')) {
		if (part === '' || part === '.') {
			continue;
		}
		if (part === '..') {
			if (parts.length === 0) {
				throw new Error(`normalizeFilename: ${raw} escapes its root`);
			}
			parts.pop();
			continue;
		}
		parts.push(part);
	}
	if (parts.length === 0) {
		throw new Error(`normalizeFilename: ${raw} is empty`);
	}
	return parts.join('/');
}

/** Join the URL prefix and a relative path into the filename the monitor stores. */
function filenameFor(urlPrefix: string, relativePath: string): string {
	const prefix = urlPrefix.trim().replace(/\/+$/, '');
	const suffix = relativePath.split(sep).join('/');
	return normalizeFilename(prefix ? `${prefix}/${suffix}` : suffix);
}

/** Walk `dir` and return every `*.map` file, sorted for a deterministic run. */
async function discoverMaps(dir: string): Promise<string[]> {
	const found: string[] = [];
	async function walk(current: string): Promise<void> {
		const entries = await readdir(current, { withFileTypes: true });
		for (const entry of entries) {
			const full = join(current, entry.name);
			if (entry.isDirectory()) {
				await walk(full);
				continue;
			}
			if (entry.isFile() && entry.name.endsWith('.map')) {
				found.push(full);
			}
		}
	}
	await walk(dir);
	found.sort();
	return found;
}

/**
 * Upload every source map under `dir` for one release.
 *
 * A refused file (unreadable, not JSON, not version 3, non-2xx answer) is
 * reported in `failed` and never deleted: the local map is the only copy, so a
 * failed upload must leave it on disk for the next attempt.
 */
export async function uploadSourceMaps(options: UploadSourceMapsOptions): Promise<UploadSourceMapsResult> {
	const endpoint = requireOption('endpoint', options.endpoint).replace(/\/+$/, '');
	const project = requireOption('project', options.project);
	const key = requireOption('key', options.key);
	const release = requireOption('release', options.release);
	const dir = requireOption('dir', options.dir);
	const urlPrefix = (options.urlPrefix ?? '').trim();

	const info = await stat(dir);
	if (!info.isDirectory()) {
		throw new Error(`uploadSourceMaps: ${dir} is not a directory`);
	}

	const url = `${endpoint}/ingest/${encodeURIComponent(project)}/sourcemaps`;
	const result: UploadSourceMapsResult = { uploaded: [], failed: [] };

	for (const path of await discoverMaps(dir)) {
		const relativePath = relative(dir, path).split(sep).join('/');
		const asset = relativePath.replace(/\.map$/, '');
		const filename = filenameFor(urlPrefix, asset);
		let document: unknown;
		try {
			document = JSON.parse(await readFile(path, 'utf8'));
		} catch (err) {
			result.failed.push({ filename, path, error: `unreadable map: ${(err as Error).message}` });
			continue;
		}
		if (!isV3(document)) {
			result.failed.push({ filename, path, error: 'not a Source Map v3 document' });
			continue;
		}

		const body = Buffer.from(JSON.stringify({ release, filename, map: document }), 'utf8');
		let status = 0;
		let reason = '';
		try {
			const response = await fetch(url, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					// The envelope is gzipped: a bundle map is megabytes of JSON.
					'Content-Encoding': 'gzip',
					'X-Monitor-Key': key,
				},
				body: gzipSync(body),
			});
			status = response.status;
			if (status < 200 || status >= 300) {
				reason = (await response.text().catch(() => '')).slice(0, 200);
			}
		} catch (err) {
			// A transport failure is a failed upload, not a crashed build.
			result.failed.push({ filename, path, bytes: body.byteLength, error: (err as Error).message });
			continue;
		}

		if (status < 200 || status >= 300) {
			result.failed.push({
				filename,
				path,
				bytes: body.byteLength,
				error: `monitor answered ${status}${reason ? `: ${reason}` : ''}`,
			});
			continue;
		}

		result.uploaded.push({ filename, path, bytes: body.byteLength });
		if (options.deleteAfterUpload) {
			await unlink(path).catch(() => undefined);
		}
	}

	return result;
}

/** A cheap pre-flight check: the monitor does the real validation. */
function isV3(document: unknown): boolean {
	if (typeof document !== 'object' || document === null) {
		return false;
	}
	const map = document as { version?: unknown; mappings?: unknown };
	return map.version === 3 && typeof map.mappings === 'string' && map.mappings.length > 0;
}
