// biome-ignore-all lint/suspicious/noTemplateCurlyInString: NSIS scripts reference defines as ${NAME}
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";

export type TargetOs = "linux" | "darwin" | "win32";
export type TargetArch = "x64" | "arm64";

export interface InstallerOptions {
	binaryPath: string;
	version: string;
	os: TargetOs;
	arch: TargetArch;
	targetId: string;
	outDir: string;
}

export interface InstallerResult {
	path: string;
}

export interface InstallerError {
	error: string;
}

type Result = InstallerResult | InstallerError;

const APP_NAME = "Token-Free Gateway";
const APP_SLUG = "token-free-gateway";
const HOMEPAGE = "https://github.com/andeya/token-free-gateway";
const MAINTAINER = "Token-Free Gateway <noreply@token-free-gateway.local>";

const TOOL_HINTS: Record<string, string> = {
	"dpkg-deb": "install dpkg (Debian/Ubuntu/Kali: sudo apt install dpkg)",
	makensis:
		"install NSIS (Debian/Ubuntu/Kali: sudo apt install nsis, macOS: brew install makensis)",
	genisoimage: "install genisoimage (Debian/Ubuntu/Kali: sudo apt install genisoimage)",
	mkisofs: "install mkisofs (Debian/Ubuntu/Kali: sudo apt install genisoimage)",
};

function findTool(commands: string[]): string | null {
	for (const command of commands) {
		const found = Bun.which(command);
		if (found) return found;
	}
	return null;
}

function requiredCommands(os: TargetOs): string[] {
	if (os === "linux") return ["dpkg-deb"];
	if (os === "win32") return ["makensis"];
	return ["genisoimage", "mkisofs"];
}

function anyCommandAvailable(commands: string[]): boolean {
	return commands.some((command) => Bun.which(command) !== null);
}

export function checkInstallerTool(os: TargetOs): string | null {
	const commands = requiredCommands(os);
	if (os === "darwin" ? anyCommandAvailable(commands) : commands.every((c) => Bun.which(c))) {
		return null;
	}
	const missing = commands.filter((command) => Bun.which(command) === null);
	return `missing ${missing.join(" or ")} — ${TOOL_HINTS[missing[0] ?? ""] ?? "install it first"}`;
}

function installerName(opts: InstallerOptions): string {
	if (opts.os === "linux") {
		const arch = opts.arch === "x64" ? "amd64" : "arm64";
		return `${APP_SLUG}_${opts.version}_${arch}.deb`;
	}
	if (opts.os === "win32") {
		return `${APP_SLUG}-${opts.version}-windows-${opts.arch}-setup.exe`;
	}
	return `${APP_SLUG}-${opts.version}-darwin-${opts.arch}.dmg`;
}

function stagingDir(opts: InstallerOptions, flavor: string): string {
	return path.join(opts.outDir, ".installers", `${flavor}-${opts.targetId}`);
}

function run(command: string[], cwd: string): { ok: true } | InstallerError {
	const result = Bun.spawnSync({ cmd: command, cwd, stdout: "pipe", stderr: "pipe" });
	if (result.exitCode === 0) return { ok: true };
	const stderr = result.stderr.toString().trim().slice(0, 500);
	const stdout = result.stdout.toString().trim().slice(0, 500);
	return {
		error: `${path.basename(command[0] ?? "command")} failed (exit ${result.exitCode})${stderr ? `: ${stderr}` : stdout ? `: ${stdout}` : ""}`,
	};
}

function createDeb(opts: InstallerOptions): Result {
	const tool = findTool(["dpkg-deb"]);
	if (!tool) return { error: checkInstallerTool("linux") ?? "dpkg-deb not found" };

	const root = stagingDir(opts, "deb");
	rmSync(root, { recursive: true, force: true });
	const binDir = path.join(root, "usr", "bin");
	const controlDir = path.join(root, "DEBIAN");
	mkdirSync(binDir, { recursive: true });
	mkdirSync(controlDir, { recursive: true });
	chmodSync(root, 0o755);
	chmodSync(path.join(root, "usr"), 0o755);
	chmodSync(binDir, 0o755);
	chmodSync(controlDir, 0o755);

	const binary = path.join(binDir, APP_SLUG);
	copyFileSync(opts.binaryPath, binary);
	chmodSync(binary, 0o755);
	symlinkSync(APP_SLUG, path.join(binDir, "tfg"));

	const installedSize = Math.ceil(statSync(binary).size / 1024);
	const architecture = opts.arch === "x64" ? "amd64" : "arm64";
	const control = [
		`Package: ${APP_SLUG}`,
		`Version: ${opts.version}`,
		"Section: utils",
		"Priority: optional",
		`Architecture: ${architecture}`,
		`Installed-Size: ${installedSize}`,
		`Maintainer: ${MAINTAINER}`,
		`Homepage: ${HOMEPAGE}`,
		"Recommends: google-chrome-stable | google-chrome | chromium | chromium-browser",
		`Description: ${APP_NAME}`,
		" Multi-provider OpenAI-compatible AI gateway powered by web sessions.",
		" Exposes authenticated web AI sessions through an OpenAI-compatible HTTP",
		" API. Chrome or Chromium is the only external runtime dependency.",
		"",
	].join("\n");
	writeFileSync(path.join(controlDir, "control"), control);

	const out = path.join(opts.outDir, installerName(opts));
	rmSync(out, { force: true });
	const built = run([tool, "--root-owner-group", "--build", root, out], opts.outDir);
	rmSync(root, { recursive: true, force: true });
	if ("error" in built) return built;
	if (!Bun.file(out).size) return { error: `dpkg-deb produced no package at ${out}` };
	return { path: out };
}

function nsisVersion(version: string): string {
	const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
	if (!match) return "0.0.0.0";
	return `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}.0`;
}

function escapeNsis(value: string): string {
	return value
		.replace(/\$/g, "$$$$")
		.replace(/"/g, '$\\"')
		.replace(/[\r\n]+/g, " ");
}

function nsisScript(
	binaryPath: string,
	shellPath: string,
	aliasPath: string,
	outPath: string,
	version: string,
	estimatedSize: number,
): string {
	const lines = [
		"Unicode true",
		'!include "MUI2.nsh"',
		'!include "FileFunc.nsh"',
		"",
		'!define APP_NAME "Token-Free Gateway"',
		'!define APP_EXE "token-free-gateway.exe"',
		'!define APP_SHELL "token-free-gateway-shell.cmd"',
		'!define APP_ALIAS "tfg.cmd"',
		'!define APP_VERSION "@@VERSION@@"',
		'!define APP_VERSION_4 "@@VERSION4@@"',
		'!define APP_PUBLISHER "Token-Free Gateway"',
		'!define APP_URL "https://github.com/andeya/token-free-gateway"',
		'!define BINARY_PATH "@@BINARY@@"',
		'!define SHELL_PATH "@@SHELL@@"',
		'!define ALIAS_PATH "@@ALIAS@@"',
		"",
		'Name "${APP_NAME}"',
		'OutFile "@@OUTFILE@@"',
		'InstallDir "$PROGRAMFILES64\\${APP_NAME}"',
		'InstallDirRegKey HKLM "Software\\${APP_NAME}" "InstallDir"',
		"RequestExecutionLevel admin",
		"SetCompressor /SOLID lzma",
		"SetCompressorDictSize 64",
		"",
		'VIProductVersion "${APP_VERSION_4}"',
		'VIAddVersionKey /LANG=1033 "ProductName" "${APP_NAME}"',
		'VIAddVersionKey /LANG=1033 "ProductVersion" "${APP_VERSION}"',
		'VIAddVersionKey /LANG=1033 "CompanyName" "${APP_PUBLISHER}"',
		'VIAddVersionKey /LANG=1033 "FileDescription" "${APP_NAME} installer"',
		'VIAddVersionKey /LANG=1033 "FileVersion" "${APP_VERSION_4}"',
		"",
		"!define MUI_ABORTWARNING",
		"!insertmacro MUI_PAGE_WELCOME",
		"!insertmacro MUI_PAGE_DIRECTORY",
		"!insertmacro MUI_PAGE_INSTFILES",
		"!insertmacro MUI_PAGE_FINISH",
		"!insertmacro MUI_UNPAGE_CONFIRM",
		"!insertmacro MUI_UNPAGE_INSTFILES",
		'!insertmacro MUI_LANGUAGE "English"',
		"",
		'Section "Token-Free Gateway" SecMain',
		'  SetOutPath "$INSTDIR"',
		'  File "/oname=${APP_EXE}" "${BINARY_PATH}"',
		'  File "/oname=${APP_SHELL}" "${SHELL_PATH}"',
		'  File "/oname=${APP_ALIAS}" "${ALIAS_PATH}"',
		'  WriteUninstaller "$INSTDIR\\Uninstall.exe"',
		"",
		'  CreateDirectory "$SMPROGRAMS\\${APP_NAME}"',
		'  CreateShortCut "$SMPROGRAMS\\${APP_NAME}\\${APP_NAME}.lnk" "$INSTDIR\\${APP_SHELL}"',
		'  CreateShortCut "$SMPROGRAMS\\${APP_NAME}\\Authorize Providers.lnk" "$INSTDIR\\${APP_EXE}" "webauth"',
		'  CreateShortCut "$SMPROGRAMS\\${APP_NAME}\\Uninstall ${APP_NAME}.lnk" "$INSTDIR\\Uninstall.exe"',
		'  CreateShortCut "$DESKTOP\\${APP_NAME}.lnk" "$INSTDIR\\${APP_SHELL}"',
		"",
		'  WriteRegStr HKLM "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_NAME}" "DisplayName" "${APP_NAME}"',
		'  WriteRegStr HKLM "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_NAME}" "DisplayVersion" "${APP_VERSION}"',
		'  WriteRegStr HKLM "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_NAME}" "Publisher" "${APP_PUBLISHER}"',
		'  WriteRegStr HKLM "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_NAME}" "DisplayIcon" "$INSTDIR\\${APP_EXE}"',
		'  WriteRegStr HKLM "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_NAME}" "InstallLocation" "$INSTDIR"',
		'  WriteRegStr HKLM "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_NAME}" "UninstallString" \'"$INSTDIR\\Uninstall.exe"\'',
		'  WriteRegStr HKLM "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_NAME}" "QuietUninstallString" \'"$INSTDIR\\Uninstall.exe" /S\'',
		'  WriteRegDWORD HKLM "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_NAME}" "NoModify" 1',
		'  WriteRegDWORD HKLM "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_NAME}" "NoRepair" 1',
		`  WriteRegDWORD HKLM "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\\${APP_NAME}" "EstimatedSize" ${estimatedSize}`,
		'  WriteRegStr HKLM "Software\\${APP_NAME}" "InstallDir" "$INSTDIR"',
		"SectionEnd",
		"",
		'Section "Uninstall"',
		'  Delete "$INSTDIR\\${APP_EXE}"',
		'  Delete "$INSTDIR\\${APP_SHELL}"',
		'  Delete "$INSTDIR\\${APP_ALIAS}"',
		'  Delete "$INSTDIR\\Uninstall.exe"',
		'  RMDir "$INSTDIR"',
		'  Delete "$SMPROGRAMS\\${APP_NAME}\\${APP_NAME}.lnk"',
		'  Delete "$SMPROGRAMS\\${APP_NAME}\\Authorize Providers.lnk"',
		'  Delete "$SMPROGRAMS\\${APP_NAME}\\Uninstall ${APP_NAME}.lnk"',
		'  RMDir "$SMPROGRAMS\\${APP_NAME}"',
		'  Delete "$DESKTOP\\${APP_NAME}.lnk"',
		'  DeleteRegKey HKLM "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${APP_NAME}"',
		'  DeleteRegKey HKLM "Software\\${APP_NAME}"',
		"SectionEnd",
		"",
	];
	return lines
		.join("\n")
		.replaceAll("@@VERSION@@", escapeNsis(version))
		.replaceAll("@@VERSION4@@", nsisVersion(version))
		.replaceAll("@@BINARY@@", escapeNsis(binaryPath))
		.replaceAll("@@SHELL@@", escapeNsis(shellPath))
		.replaceAll("@@ALIAS@@", escapeNsis(aliasPath))
		.replaceAll("@@OUTFILE@@", escapeNsis(outPath));
}

function createExe(opts: InstallerOptions): Result {
	const tool = findTool(["makensis"]);
	if (!tool) return { error: checkInstallerTool("win32") ?? "makensis not found" };

	const root = stagingDir(opts, "nsis");
	rmSync(root, { recursive: true, force: true });
	mkdirSync(root, { recursive: true });

	const shell = path.join(root, "token-free-gateway-shell.cmd");
	writeFileSync(
		shell,
		[
			"@echo off",
			'set "PATH=%~dp0;%PATH%"',
			"title Token-Free Gateway",
			`echo Token-Free Gateway v${opts.version}`,
			"echo.",
			"echo Commands: token-free-gateway webauth ^| start ^| stop ^| status ^| serve",
			"echo.",
			"cmd /k",
			"",
		].join("\r\n"),
	);

	const alias = path.join(root, "tfg.cmd");
	writeFileSync(alias, '@echo off\r\n"%~dp0token-free-gateway.exe" %*\r\n');

	const out = path.join(opts.outDir, installerName(opts));
	const script = path.join(root, "installer.nsi");
	const estimatedSize = Math.ceil(statSync(opts.binaryPath).size / 1024);
	writeFileSync(
		script,
		nsisScript(opts.binaryPath, shell, alias, out, opts.version, estimatedSize),
	);
	rmSync(out, { force: true });

	const built = run([tool, process.platform === "win32" ? "/V2" : "-V2", script], opts.outDir);
	rmSync(root, { recursive: true, force: true });
	if ("error" in built) return built;
	if (!Bun.file(out).size) return { error: `makensis produced no installer at ${out}` };
	return { path: out };
}

function dmgReadme(opts: InstallerOptions, binaryName: string): string {
	return `Token-Free Gateway v${opts.version} (macOS ${opts.arch})

1. Open Terminal.
2. Install the binary and its short alias (choose one):
     sudo cp -a "${binaryName}" tfg /usr/local/bin/
   or, without sudo:
     mkdir -p ~/.local/bin
     cp -a "${binaryName}" tfg ~/.local/bin/
3. Make sure Chrome or Chromium is installed.
4. Authorize providers:  tfg webauth        (or token-free-gateway webauth)
5. Start the gateway:     tfg start          (or token-free-gateway start)

Docs: ${HOMEPAGE}
`;
}

function createDmg(opts: InstallerOptions): Result {
	const tool = findTool(["genisoimage", "mkisofs"]);
	if (!tool) return { error: checkInstallerTool("darwin") ?? "genisoimage not found" };

	const root = stagingDir(opts, "dmg");
	rmSync(root, { recursive: true, force: true });
	mkdirSync(root, { recursive: true });

	const binary = path.join(root, APP_SLUG);
	copyFileSync(opts.binaryPath, binary);
	chmodSync(binary, 0o755);
	symlinkSync(APP_SLUG, path.join(root, "tfg"));
	writeFileSync(path.join(root, "README.txt"), dmgReadme(opts, APP_SLUG));

	const out = path.join(opts.outDir, installerName(opts));
	rmSync(out, { force: true });
	const built = run(
		[tool, "-D", "-V", APP_NAME, "-no-pad", "-r", "-hfs", "-file-mode", "0777", "-o", out, root],
		opts.outDir,
	);
	rmSync(root, { recursive: true, force: true });
	if ("error" in built) return built;
	if (!Bun.file(out).size) return { error: `genisoimage produced no image at ${out}` };
	return { path: out };
}

export function createInstaller(opts: InstallerOptions): Result {
	if (opts.os === "linux") return createDeb(opts);
	if (opts.os === "win32") return createExe(opts);
	return createDmg(opts);
}
