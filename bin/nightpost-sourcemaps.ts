#!/usr/bin/env node
/**
 * `nightpost-sourcemaps` — upload the source maps a build just emitted.
 *
 * A thin wrapper around `uploadSourceMaps`: flags and NIGHTPOST_* env only.
 *
 *   nightpost-sourcemaps --dir dist --release v1.2.3 --url-prefix /static
 *   NIGHTPOST_URL=... NIGHTPOST_PROJECT=... NIGHTPOST_KEY=... nightpost-sourcemaps --dir dist
 *
 * Node runs this file directly through type stripping, so it needs node >= 22.18
 * (or 22.6 with --experimental-strip-types). The library itself has no such
 * requirement; only this bin does.
 */
import { uploadSourceMaps } from '../src/sourcemaps.ts';

interface Flags {
	endpoint?: string;
	project?: string;
	key?: string;
	release?: string;
	dir?: string;
	urlPrefix?: string;
	deleteAfterUpload?: boolean;
}

const USAGE = `usage: nightpost-sourcemaps --dir <path> [options]

  --dir <path>            build output to walk (required)
  --release <id>          release identifier the errors carry (required)
  --endpoint <url>        monitor origin            (env NIGHTPOST_URL)
  --project <key>         project key               (env NIGHTPOST_PROJECT)
  --key <secret>          project ingest key        (env NIGHTPOST_KEY)
  --url-prefix <prefix>   prepended to every filename, e.g. /static
  --delete                delete each .map after its own 2xx upload
  -h, --help              this text`;

/** Parse argv into flags. Unknown flags are an error, never silently ignored. */
function parse(argv: string[]): Flags {
	const flags: Flags = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		switch (arg) {
			case '-h':
			case '--help':
				console.log(USAGE);
				process.exit(0);
				break;
			case '--delete':
				flags.deleteAfterUpload = true;
				break;
			case '--dir':
				flags.dir = argv[++i];
				break;
			case '--release':
				flags.release = argv[++i];
				break;
			case '--endpoint':
				flags.endpoint = argv[++i];
				break;
			case '--project':
				flags.project = argv[++i];
				break;
			case '--key':
				flags.key = argv[++i];
				break;
			case '--url-prefix':
				flags.urlPrefix = argv[++i];
				break;
			default:
				throw new Error(`unknown flag ${arg}`);
		}
	}
	return flags;
}

async function main(): Promise<void> {
	const flags = parse(process.argv.slice(2));
	const env = process.env;
	try {
		const result = await uploadSourceMaps({
			endpoint: flags.endpoint ?? env.NIGHTPOST_URL ?? '',
			project: flags.project ?? env.NIGHTPOST_PROJECT ?? '',
			key: flags.key ?? env.NIGHTPOST_KEY ?? '',
			release: flags.release ?? env.NIGHTPOST_RELEASE ?? '',
			dir: flags.dir ?? '',
			urlPrefix: flags.urlPrefix,
			deleteAfterUpload: flags.deleteAfterUpload,
		});
		for (const file of result.uploaded) {
			console.log(`uploaded ${file.filename} (${file.bytes ?? 0} bytes)`);
		}
		for (const file of result.failed) {
			console.error(`failed ${file.filename}: ${file.error}`);
		}
		process.exitCode = result.failed.length === 0 ? 0 : 1;
	} catch (err) {
		console.error((err as Error).message);
		console.error(USAGE);
		process.exitCode = 2;
	}
}

void main();
