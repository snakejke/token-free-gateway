#!/usr/bin/env bun
/**
 * Local cross-platform build: compile → verify → smoke-test → package → checksum.
 *
 * Cross-compiles the standalone gateway for every supported platform from the
 * current machine (Bun cross-compiles natively — no CI required), verifies each
 * artifact, smoke-tests binaries that can run on this host, then produces the
 * same tar.gz assets + SHA256 checksums as a GitHub Release, so the build can
 * be fully inspected before publishing.
 *
 * Usage:
 *   bun scripts/build.ts                  # build every target (default)
 *   bun scripts/build.ts win              # Windows only (win32-x64)
 *   bun scripts/build.ts mac              # macOS only (darwin-x64 + darwin-arm64)
 *   bun scripts/build.ts linux win32-x64  # explicit target ids
 *   bun scripts/build.ts --list           # list available targets
 *
 * Options:
 *   --no-package    Skip tar.gz archives, installers and checksums
 *   --no-installers Skip .deb / .exe / .dmg installer generation
 *   --no-verify     Skip artifact verification and smoke tests
 *   --no-smoke      Verify artifacts but skip the serve smoke test
 *   --help, -h      Show this help
 *
 * Output (all under dist/, gitignored):
 *   token-free-gateway-<platform>[(.exe)]         compiled binaries
 *   token-free-gateway-<platform>-v<ver>.tar.gz   release-style archives
 *   token-free-gateway_<ver>_<arch>.deb           Debian/Ubuntu/Kali package
 *   token-free-gateway-<ver>-windows-x64-setup.exe  Windows installer (NSIS)
 *   token-free-gateway-<ver>-darwin-<arch>.dmg    macOS disk image
 *   checksums-sha256.txt                          sha256sum-compatible list
 *
 * Notes:
 *   - The serve smoke test only runs for the target that matches this host
 *     (foreign binaries cannot be executed without an emulator). During the
 *     boot it shadows node_modules/playwright-core, so the binary must be
 *     fully self-contained — any runtime dependency on the build tree (e.g. a
 *     require.resolve baked in at compile time) fails the build here instead
 *     of on the end user's machine.
 *   - Packaging uses the system `tar` (preinstalled on Linux, macOS and
 *     Windows 10 1803+).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkInstallerTool, createInstaller } from "./installers.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DIST = path.join(ROOT, "dist");

/** Must match the marker scripts/postinstall.ts writes into playwright-core. */
const BUN_WS_PATCH_MARKER = "/* BUN_WS_PATCHED */";
/** Must match the marker scripts/postinstall.ts writes into nodePlatform.js. */
const COREDIR_PATCH_MARKER = "TFG_COREDIR_PATCHED";

/** playwright-core install dir, shadowed during the serve smoke test. */
const PW_DIR = path.join(ROOT, "node_modules", "playwright-core");
const PW_SHADOW = path.join(ROOT, "node_modules", ".playwright-core-shadowed");

/** Sanity floor — a healthy compiled binary is ~80–120 MB uncompressed. */
const MIN_BINARY_BYTES = 10 * 1024 * 1024;

/** How long the serve smoke test waits for the gateway to accept requests. */
const BOOT_TIMEOUT_MS = 15_000;

interface Target {
	/** npm platform id — also used in archive names (e.g. win32-x64). */
	id: string;
	/** Binary file name without extension (matches the GitHub Release assets). */
	artifact: string;
	/** `bun build --target` value. */
	bunTarget: string;
	os: "linux" | "darwin" | "win32";
	arch: "x64" | "arm64";
}

const ALL_TARGETS: Target[] = [
	{
		id: "linux-x64",
		artifact: "token-free-gateway-linux-x64",
		bunTarget: "bun-linux-x64",
		os: "linux",
		arch: "x64",
	},
	{
		id: "linux-arm64",
		artifact: "token-free-gateway-linux-arm64",
		bunTarget: "bun-linux-arm64",
		os: "linux",
		arch: "arm64",
	},
	{
		id: "darwin-x64",
		artifact: "token-free-gateway-darwin-x64",
		bunTarget: "bun-darwin-x64",
		os: "darwin",
		arch: "x64",
	},
	{
		id: "darwin-arm64",
		artifact: "token-free-gateway-darwin-arm64",
		bunTarget: "bun-darwin-arm64",
		os: "darwin",
		arch: "arm64",
	},
	{
		id: "win32-x64",
		artifact: "token-free-gateway-windows-x64",
		bunTarget: "bun-windows-x64",
		os: "win32",
		arch: "x64",
	},
];

const ALIASES: Record<string, string[]> = {
	all: ALL_TARGETS.map((t) => t.id),
	win: ["win32-x64"],
	windows: ["win32-x64"],
	win32: ["win32-x64"],
	mac: ["darwin-x64", "darwin-arm64"],
	macos: ["darwin-x64", "darwin-arm64"],
	darwin: ["darwin-x64", "darwin-arm64"],
	linux: ["linux-x64", "linux-arm64"],
};

/** Executable magic prefixes expected per OS (checked on the first bytes). */
const MAGIC_PREFIXES: Record<Target["os"], string[]> = {
	linux: ["7f454c46"], // ELF
	win32: ["4d5a"], // MZ (PE)
	// Mach-O 64-bit LE, Mach-O 32-bit BE, universal/fat binaries
	darwin: ["cffaedfe", "feedfacf", "cafebabe", "cafebabf"],
};
const HELP = `Local cross-platform build for token-free-gateway

Usage:
  bun scripts/build.ts [targets...] [options]

Targets (default: all):
  linux-x64  linux-arm64  darwin-x64  darwin-arm64  win32-x64
  Aliases: all, linux, mac, win

Options:
  --no-package    Skip tar.gz archives, installers and checksums
  --no-installers Skip .deb / .exe / .dmg installer generation
  --no-verify     Skip artifact verification and smoke tests
  --no-smoke      Verify artifacts but skip the serve smoke test
  --list          List available targets
  --help, -h      Show this help

Output (dist/): binaries, token-free-gateway-<platform>-v<ver>.tar.gz,
.deb / .exe / .dmg installers, checksums-sha256.txt — ready to verify locally
and upload to a GitHub Release.`;

interface Args {
	targets: Target[];
	help: boolean;
	list: boolean;
	verify: boolean;
	smoke: boolean;
	pack: boolean;
	installers: boolean;
}

function parseArgs(argv: string[]): Args {
	let help = false;
	let list = false;
	let verify = true;
	let smoke = true;
	let pack = true;
	let installers = true;
	const selected: string[] = [];

	for (const arg of argv) {
		if (arg === "--help" || arg === "-h") help = true;
		else if (arg === "--list") list = true;
		else if (arg === "--no-verify") verify = false;
		else if (arg === "--no-smoke") smoke = false;
		else if (arg === "--no-package") pack = false;
		else if (arg === "--no-installers") installers = false;
		else if (arg.startsWith("--")) {
			console.error(`Unknown option: ${arg}`);
			console.error("Run 'bun scripts/build.ts --help' for usage.");
			process.exit(1);
		} else selected.push(arg.toLowerCase());
	}

	const ids = resolveTargetIds(selected.length > 0 ? selected : ["all"]);
	const targets: Target[] = [];
	for (const id of ids) {
		const target = ALL_TARGETS.find((t) => t.id === id);
		if (target) targets.push(target);
	}
	return { targets, help, list, verify, smoke, pack, installers: installers && pack };
}

function resolveTargetIds(tokens: string[]): string[] {
	const ids: string[] = [];
	for (const token of tokens) {
		const matches = ALIASES[token] ?? (ALL_TARGETS.some((t) => t.id === token) ? [token] : null);
		if (!matches) {
			const valid = [...ALL_TARGETS.map((t) => t.id), ...Object.keys(ALIASES)].join(", ");
			console.error(`Unknown target: ${token}\nValid targets: ${valid}`);
			process.exit(1);
		}
		for (const id of matches) {
			if (!ids.includes(id)) ids.push(id);
		}
	}
	return ids;
}

/** The target whose binary can actually be executed on this machine. */
function hostTargetId(): string | null {
	const os = process.platform;
	if (os !== "linux" && os !== "darwin" && os !== "win32") return null;
	if (process.arch !== "x64" && process.arch !== "arm64") return null;
	return `${os}-${process.arch}`;
}

/**
 * Preflight: catch the dependency problems that produce a "built but broken"
 * binary before spending time compiling.
 */
function preflight(targets: Target[], installers: boolean): string[] {
	const problems: string[] = [];

	// Recover playwright-core if a previous smoke run was interrupted mid-shadow.
	if (!existsSync(PW_DIR) && existsSync(PW_SHADOW)) {
		try {
			renameSync(PW_SHADOW, PW_DIR);
		} catch {
			problems.push(
				`playwright-core is stuck shadowed at ${PW_SHADOW} — move it back to ${PW_DIR}.`,
			);
			return problems;
		}
	}

	const transportPath = path.join(PW_DIR, "lib", "server", "transport.js");
	const platformPath = path.join(PW_DIR, "lib", "server", "utils", "nodePlatform.js");

	if (!existsSync(PW_DIR)) {
		problems.push("playwright-core is not installed — run `bun install` first.");
		return problems;
	}
	if (!existsSync(transportPath)) {
		problems.push("playwright-core layout changed (transport.js missing) — run `bun install`.");
		return problems;
	}
	if (!readFileSync(transportPath, "utf-8").includes(BUN_WS_PATCH_MARKER)) {
		problems.push(
			"playwright-core is not patched for Bun WebSocket support — run `bun install` so the " +
				"postinstall patch is applied; building without it yields a binary that breaks CDP at runtime.",
		);
	}
	if (!existsSync(platformPath)) {
		problems.push("playwright-core layout changed (nodePlatform.js missing) — run `bun install`.");
		return problems;
	}
	if (!readFileSync(platformPath, "utf-8").includes(COREDIR_PATCH_MARKER)) {
		problems.push(
			"playwright-core nodePlatform.js is not patched for portable coreDir resolution — run " +
				"`bun install` so the postinstall patch is applied; without it the binary crashes at " +
				"startup on any machine other than the build host ('Cannot find module " +
				".../playwright-core/package.json').",
		);
	}

	if (installers) {
		const checked = new Set<Target["os"]>();
		for (const target of targets) {
			if (checked.has(target.os)) continue;
			checked.add(target.os);
			const problem = checkInstallerTool(target.os);
			if (problem) problems.push(`${target.os} installer: ${problem}`);
		}
	}
	return problems;
}
function readVersion(): string {
	const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf-8")) as {
		version: string;
	};
	return pkg.version;
}

function magicHex(head: Uint8Array): string {
	return Array.from(head, (b) => b.toString(16).padStart(2, "0")).join("");
}

function formatBytes(bytes: number): string {
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Compile one target with the same flags as package.json / release.yml. */
function compile(t: Target): { binPath: string } | { error: string } {
	const outfile = path.join(DIST, t.artifact);
	rmSync(outfile, { force: true });
	rmSync(`${outfile}.exe`, { force: true });

	const result = Bun.spawnSync({
		cmd: [
			process.execPath,
			"build",
			"index.ts",
			"--compile",
			"--external",
			"chromium-bidi",
			"--external",
			"electron",
			`--target=${t.bunTarget}`,
			`--outfile=${outfile}`,
		],
		cwd: ROOT,
		stdout: "inherit",
		stderr: "inherit",
	});

	if (result.exitCode !== 0) return { error: `bun build exited with code ${result.exitCode}` };
	// Bun appends `.exe` itself for Windows targets — accept either name.
	const exePath = `${outfile}.exe`;
	const binPath = existsSync(exePath) ? exePath : outfile;
	if (!existsSync(binPath)) return { error: `expected output not found: ${outfile}` };
	return { binPath };
}

/** Verify size and executable header (ELF / Mach-O / PE) of a built binary. */
async function verifyArtifact(t: Target, binPath: string): Promise<string[]> {
	const errors: string[] = [];
	const file = Bun.file(binPath);

	const size = (await file.size) ?? 0;
	if (size < MIN_BINARY_BYTES) {
		errors.push(`suspiciously small (${formatBytes(size)} < ${formatBytes(MIN_BINARY_BYTES)})`);
	}

	const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
	const hex = magicHex(head);
	if (!MAGIC_PREFIXES[t.os].some((prefix) => hex.startsWith(prefix))) {
		errors.push(`bad executable header 0x${hex} — not a ${t.os} ${t.arch} binary`);
	}
	return errors;
}

/** Pick a free TCP port by binding and immediately releasing it. */
function findFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address !== null ? address.port : 0;
			server.close(() =>
				port > 0 ? resolve(port) : reject(new Error("could not allocate a free port")),
			);
		});
	});
}

function sleep(ms: number): Promise<void> {
	return Bun.sleep(ms);
}
/**
 * Smoke test a host-runnable binary:
 *   1. `--version` and `--help` respond correctly
 *   2. `serve` actually boots and answers an HTTP request (this is where a
 *      missing/misbundled dependency shows up — the failure mode a broken
 *      release build hits)
 */
async function smokeTest(binPath: string): Promise<string[]> {
	const errors: string[] = [];

	// 1. CLI smoke
	const versionRun = Bun.spawnSync({ cmd: [binPath, "--version"], stdout: "pipe", stderr: "pipe" });
	const versionOut = versionRun.stdout.toString();
	if (versionRun.exitCode !== 0 || !/^token-free-gateway \d+\.\d+\.\d+/m.test(versionOut)) {
		errors.push(
			`'--version' failed (exit ${versionRun.exitCode}): ${versionOut.trim().slice(0, 200)}`,
		);
	}
	const helpRun = Bun.spawnSync({ cmd: [binPath, "--help"], stdout: "pipe", stderr: "pipe" });
	const helpOut = helpRun.stdout.toString();
	if (helpRun.exitCode !== 0 || !helpOut.includes("Token-Free Gateway")) {
		errors.push(`'--help' failed (exit ${helpRun.exitCode}): ${helpOut.trim().slice(0, 200)}`);
	}
	if (errors.length > 0) return errors;

	// 2. Serve boot smoke
	const bootError = await serveBootSmoke(binPath);
	if (bootError) errors.push(bootError);
	return errors;
}

/** Boot `serve` on a free port, probe it over HTTP, then shut it down. */
async function serveBootSmoke(binPath: string): Promise<string | null> {
	let port: number;
	try {
		port = await findFreePort();
	} catch (err) {
		return `smoke test: could not allocate a port — ${err instanceof Error ? err.message : String(err)}`;
	}

	// Shadow playwright-core during the boot so the binary runs under the same
	// conditions as on a machine that never had this source tree: any runtime
	// dependency on build-host paths (e.g. a require.resolve baked in at
	// compile time) fails here instead of on the end user's machine.
	if (!existsSync(PW_DIR) && existsSync(PW_SHADOW)) {
		try {
			renameSync(PW_SHADOW, PW_DIR); // recover from a previously interrupted run
		} catch {
			// reported by the rename below
		}
	}
	try {
		renameSync(PW_DIR, PW_SHADOW);
	} catch (err) {
		return (
			`smoke test: could not shadow playwright-core — ` +
			`${err instanceof Error ? err.message : String(err)} ` +
			`(if ${PW_SHADOW} exists next to a missing playwright-core, move it back)`
		);
	}

	try {
		const proc = Bun.spawn({
			cmd: [binPath, "serve"],
			cwd: ROOT,
			env: { ...process.env, TFG_PORT: String(port), TFG_API_KEY: "" } as Record<string, string>,
			stdout: "pipe",
			stderr: "pipe",
		});

		// Drain output in the background so a crash report is available on failure.
		const collect = (stream: ReadableStream<Uint8Array>): Promise<string> =>
			(async () => {
				let out = "";
				const reader = stream.getReader();
				const decoder = new TextDecoder();
				try {
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						out += decoder.decode(value, { stream: true });
						if (out.length > 16_384) out = out.slice(-8_192);
					}
				} catch {
					// stream closed with the process
				}
				return out;
			})();
		const stdoutDone = collect(proc.stdout);
		const stderrDone = collect(proc.stderr);

		let probeError: string | null = null;
		try {
			const deadline = Date.now() + BOOT_TIMEOUT_MS;
			let responded = false;
			while (Date.now() < deadline && !responded) {
				if (proc.exitCode !== null) {
					const [out, errOut] = await Promise.all([stdoutDone, stderrDone]);
					return `smoke test: 'serve' exited early (code ${proc.exitCode})\n${(out + errOut).trim().slice(0, 2000)}`;
				}
				try {
					const res = await fetch(`http://127.0.0.1:${port}/__build-smoke`, {
						signal: AbortSignal.timeout(2000),
					});
					const body = await res.text();
					if (res.status === 404 && body.includes("Unknown endpoint")) {
						responded = true;
						break;
					}
					probeError = `unexpected response: HTTP ${res.status} ${body.slice(0, 200)}`;
					break;
				} catch {
					await sleep(200);
				}
			}
			if (!responded && !probeError) {
				probeError = `gateway did not answer on port ${port} within ${BOOT_TIMEOUT_MS / 1000}s`;
			}
		} finally {
			if (proc.exitCode === null) {
				try {
					proc.kill("SIGTERM");
				} catch {
					// already gone
				}
				const stopped = await Promise.race([
					proc.exited.then(() => true),
					sleep(3000).then(() => false),
				]);
				if (!stopped) {
					try {
						proc.kill(9);
					} catch {
						// already gone
					}
				}
			}
		}
		return probeError;
	} finally {
		try {
			if (existsSync(PW_SHADOW) && !existsSync(PW_DIR)) {
				renameSync(PW_SHADOW, PW_DIR);
			}
		} catch {
			// keep the shadow path visible for manual restoration
		}
	}
}
/** Create a release-style tar.gz containing the binary. */
function packageArchive(
	t: Target,
	binPath: string,
	version: string,
): { archive: string } | { error: string } {
	const archive = path.join(DIST, `token-free-gateway-${t.id}-v${version}.tar.gz`);
	rmSync(archive, { force: true });
	const result = Bun.spawnSync({
		cmd: ["tar", "czf", archive, "-C", DIST, path.basename(binPath)],
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) {
		return {
			error: `tar failed (exit ${result.exitCode}): ${result.stderr.toString().trim().slice(0, 300)}`,
		};
	}
	if (!existsSync(archive)) return { error: `tar produced no archive at ${archive}` };
	return { archive };
}

/** Write sha256sum-compatible checksums for the produced archives and installers. */
async function writeChecksums(files: string[]): Promise<void> {
	const lines: string[] = [];
	for (const file of [...files].sort()) {
		const hasher = new Bun.CryptoHasher("sha256");
		hasher.update(await Bun.file(file).arrayBuffer());
		lines.push(`${hasher.digest("hex")}  ${path.basename(file)}`);
	}
	writeFileSync(path.join(DIST, "checksums-sha256.txt"), `${lines.join("\n")}\n`);
}

function listTargets(): void {
	console.log("Available targets (default: all):\n");
	for (const t of ALL_TARGETS) {
		const host = t.id === hostTargetId() ? "  ← this host (smoke test runs)" : "";
		console.log(`  ${t.id.padEnd(14)} ${t.bunTarget}${host}`);
	}
	console.log(`\nAliases: ${Object.keys(ALIASES).join(", ")}`);
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	if (args.help) {
		console.log(HELP);
		return;
	}
	if (args.list) {
		listTargets();
		return;
	}

	const problems = preflight(args.targets, args.installers);
	if (problems.length > 0) {
		for (const problem of problems) console.error(`✗ Preflight failed: ${problem}`);
		process.exit(1);
	}

	mkdirSync(DIST, { recursive: true });
	const version = readVersion();
	const hostId = hostTargetId();
	const failures: string[] = [];
	const archives: string[] = [];
	const installers: string[] = [];

	console.log(
		`Building token-free-gateway v${version} → ${args.targets.length} target(s), dist/\n`,
	);

	for (const t of args.targets) {
		const notes: string[] = [];

		// 1. Compile
		const built = compile(t);
		if ("error" in built) {
			console.log(`✗ ${t.id.padEnd(14)} compile failed — ${built.error}`);
			failures.push(`${t.id}: compile failed — ${built.error}`);
			continue;
		}

		// 2. Verify artifact
		if (args.verify) {
			const errors = await verifyArtifact(t, built.binPath);
			if (errors.length > 0) {
				console.log(`✗ ${t.id.padEnd(14)} verify failed — ${errors.join("; ")}`);
				failures.push(`${t.id}: verify failed — ${errors.join("; ")}`);
				continue;
			}
			notes.push("verify ✓");
		}

		// 3. Smoke test (host-runnable binaries only)
		if (args.verify && args.smoke) {
			if (t.id === hostId) {
				const errors = await smokeTest(built.binPath);
				if (errors.length > 0) {
					console.log(`✗ ${t.id.padEnd(14)} smoke failed — ${errors.join("; ")}`);
					failures.push(`${t.id}: smoke failed — ${errors.join("; ")}`);
					continue;
				}
				notes.push("smoke ✓");
			} else {
				notes.push("smoke – (not host-runnable)");
			}
		}

		// 4. Package
		let archiveName = "";
		if (args.pack) {
			const packed = packageArchive(t, built.binPath, version);
			if ("error" in packed) {
				console.log(`✗ ${t.id.padEnd(14)} package failed — ${packed.error}`);
				failures.push(`${t.id}: package failed — ${packed.error}`);
				continue;
			}
			archives.push(packed.archive);
			archiveName = path.basename(packed.archive);
			notes.push("tar.gz ✓");
		}

		// 5. Installer
		let installerName = "";
		if (args.installers) {
			const flavor = t.os === "linux" ? "deb" : t.os === "win32" ? "exe" : "dmg";
			const installer = createInstaller({
				binaryPath: built.binPath,
				version,
				os: t.os,
				arch: t.arch,
				targetId: t.id,
				outDir: DIST,
			});
			if ("error" in installer) {
				console.log(`✗ ${t.id.padEnd(14)} ${flavor} failed — ${installer.error}`);
				failures.push(`${t.id}: ${flavor} failed — ${installer.error}`);
				continue;
			}
			installers.push(installer.path);
			installerName = path.basename(installer.path);
			notes.push(`${flavor} ✓`);
		}

		const size = formatBytes((await Bun.file(built.binPath).size) ?? 0);
		const details = [archiveName, installerName].filter(Boolean).map((name) => `  └─ ${name}`);
		console.log(
			`✓ ${t.id.padEnd(14)} ${path.relative(ROOT, built.binPath)}  (${size})  ${notes.join("  ")}` +
				(details.length > 0 ? `\n${details.join("\n")}` : ""),
		);
	}

	const packaged = [...archives, ...installers];
	if (args.pack && packaged.length > 0) {
		await writeChecksums(packaged);
	}

	console.log("");
	if (failures.length > 0) {
		console.error(`Build FAILED: ${failures.length}/${args.targets.length} target(s) errored:`);
		for (const failure of failures) console.error(`  ✗ ${failure}`);
		process.exit(1);
	}

	console.log(`Done. ${args.targets.length}/${args.targets.length} target(s) OK.`);
	console.log("  Binaries:  dist/token-free-gateway-*");
	if (args.pack) {
		console.log(`  Archives:  dist/token-free-gateway-*-v${version}.tar.gz`);
	}
	if (args.installers) {
		console.log("  Installers: dist/*.deb, dist/*-setup.exe, dist/*.dmg");
	}
	if (packaged.length > 0) {
		console.log("  Checksums: dist/checksums-sha256.txt");
	}
}

await main();
