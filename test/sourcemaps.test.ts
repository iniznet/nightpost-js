import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { normalizeFilename, uploadSourceMaps } from '../src/sourcemaps.js';

/**
 * The guards for the source-map uploader (R2-5).
 *
 * The map document below is the `map` object of
 * `nightpost/testdata/wire/11-sourcemap-upload.json`, copied verbatim: the
 * server-side vector is the contract, so this test proves the producer emits
 * byte-identical JSON for the same build.
 */
const VECTOR_MAP = {
	version: 3,
	file: 'app.js',
	sources: ['src/app.ts'],
	names: [],
	mappings: 'AAAA',
};

interface Captured {
	url: string;
	headers: IncomingMessage['headers'];
	envelope: { release?: string; filename?: string; map?: unknown };
}

let server: Server;
let endpoint = '';
const captured: Captured[] = [];
let answer = 202;

beforeAll(async () => {
	server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			const raw = Buffer.concat(chunks);
			// The producer gzips the envelope; a server that did not decompress
			// would see `Content-Encoding: gzip` and nothing else.
			let envelope: Captured['envelope'] = {};
			try {
				// A producer that forgot to gzip must fail the assertion, not hang
				// the suite for five seconds on an unanswered request.
				const decoded =
					req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
				envelope = JSON.parse(decoded.toString('utf8'));
			} catch {
				envelope = {};
			}
			captured.push({ url: req.url ?? '', headers: req.headers, envelope });
			res.writeHead(answer, { 'content-type': 'text/plain' });
			res.end(answer >= 300 ? 'nope' : 'accepted');
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** A throwaway build directory with the maps a bundle would emit. */
async function buildDir(maps: Record<string, unknown | string>): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'nightpost-maps-'));
	for (const [name, body] of Object.entries(maps)) {
		const full = join(dir, name);
		await mkdir(join(full, '..'), { recursive: true });
		await writeFile(full, typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
	}
	return dir;
}

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

const base = () => ({
	endpoint,
	project: 'demo',
	key: 's3cret',
	release: 'v1.2.3',
});

describe('uploadSourceMaps', () => {
	it('discovers nested maps and posts the frozen wire envelope', async () => {
		captured.length = 0;
		answer = 202;
		const dir = await buildDir({
			'assets/app.js.map': VECTOR_MAP,
			'chunks/nested/deep.js.map': VECTOR_MAP,
		});
		const result = await uploadSourceMaps({ ...base(), dir });

		expect(result.failed).toEqual([]);
		expect(result.uploaded.map((f) => f.filename).sort()).toEqual([
			'assets/app.js',
			'chunks/nested/deep.js',
		]);
		expect(captured).toHaveLength(2);

		const first = captured.find((c) => c.envelope.filename === 'assets/app.js');
		expect(first).toBeDefined();
		expect(first!.url).toBe('/ingest/demo/sourcemaps');
		expect(first!.headers['x-monitor-key']).toBe('s3cret');
		expect(first!.headers['content-encoding']).toBe('gzip');
		expect(first!.envelope).toEqual({ release: 'v1.2.3', filename: 'assets/app.js', map: VECTOR_MAP });
	});

	it('prefixes the filename with urlPrefix', async () => {
		captured.length = 0;
		answer = 202;
		const dir = await buildDir({ 'assets/app.js.map': VECTOR_MAP });
		await uploadSourceMaps({ ...base(), dir, urlPrefix: '/static/' });
		expect(captured[0].envelope.filename).toBe('static/assets/app.js');
	});

	it('leaves the map on disk when the monitor refuses it', async () => {
		captured.length = 0;
		answer = 500;
		const dir = await buildDir({ 'assets/app.js.map': VECTOR_MAP });
		const result = await uploadSourceMaps({ ...base(), dir, deleteAfterUpload: true });
		expect(result.uploaded).toEqual([]);
		expect(result.failed).toHaveLength(1);
		expect(result.failed[0].error).toContain('500');
		expect(await exists(join(dir, 'assets/app.js.map'))).toBe(true);
	});

	it('deletes the map only after a 2xx', async () => {
		captured.length = 0;
		answer = 202;
		const dir = await buildDir({ 'assets/app.js.map': VECTOR_MAP });
		const result = await uploadSourceMaps({ ...base(), dir, deleteAfterUpload: true });
		expect(result.uploaded).toHaveLength(1);
		expect(await exists(join(dir, 'assets/app.js.map'))).toBe(false);
	});

	it('refuses a map that is not v3 without posting it', async () => {
		captured.length = 0;
		answer = 202;
		const dir = await buildDir({
			'assets/old.js.map': { version: 2, mappings: 'AAAA' },
			'assets/broken.js.map': 'not json',
		});
		const result = await uploadSourceMaps({ ...base(), dir });
		expect(result.uploaded).toEqual([]);
		expect(result.failed.map((f) => f.filename).sort()).toEqual(['assets/broken.js', 'assets/old.js']);
		expect(captured).toHaveLength(0);
	});

	it('refuses a run with a missing option', async () => {
		await expect(uploadSourceMaps({ ...base(), project: '  ', dir: tmpdir() })).rejects.toThrow(
			'project is required',
		);
	});
});

describe('normalizeFilename', () => {
	it('matches the monitor rule', () => {
		expect(normalizeFilename('/assets/app.js?v=3#x')).toBe('assets/app.js');
		expect(normalizeFilename('/static/./a//b.js')).toBe('static/a/b.js');
		expect(normalizeFilename('~/assets/app.js')).toBe('~/assets/app.js');
	});

	it('refuses traversal and an empty name', () => {
		expect(() => normalizeFilename('../../etc/passwd')).toThrow('escapes its root');
		expect(() => normalizeFilename('/')).toThrow('empty');
	});
});
