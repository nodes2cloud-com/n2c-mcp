import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import {
  type AuthMode,
  buildSetup,
  type ConfigLocation,
  findClient,
  listedClients,
  MCP_ENDPOINTS,
  MCP_SERVER_NAME,
  type McpClient,
  type McpEnvironment,
  type OsName,
  proxyEntry,
  type SetupStep,
  setupContext,
  toJson,
  wrapAt,
} from "./clients/index.js";
import { endpointProblem, gitIgnoreStatus, isNodes2CloudHost, staysInside } from "./security.js";

type Scope = ConfigLocation["scope"];
type ConfigStep = Extract<SetupStep, { kind: "config" }>;

const TOKEN_PREFIX = "n2c_pat_";
const TOKEN_PROMPT = `Enter your Nodes2Cloud Personal Access Token (${TOKEN_PREFIX}...): `;
/**
 * The shape Nodes2Cloud issues: `n2c_pat_` + a UUID's 32 hex digits without dashes
 * (n2c-api `apps/api/src/routes/mcp-tokens.ts`). Anything else, such as the docs'
 * `n2c_pat_...` placeholder, would be written into the config and fail every call.
 */
const TOKEN_PATTERN = /^n2c_pat_[0-9a-f]{32}$/;
const TOKEN_HELP =
  "Create one in Nodes2Cloud under Integrations → Headless & CI Tokens, or skip the token: clients that support it sign in through the browser (OAuth).";

// --- Pure helpers (exported for tests) ---------------------------------------

/** Strips comments and trailing commas from JSON/JSONC text safely without touching quoted strings. */
export function stripJsonComments(str: string): string {
  return str
    .replace(
      /("(\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*")|(\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g,
      (match, stringGroup) => {
        return stringGroup ? match : "";
      },
    )
    .replace(/,(\s*[}\]])/g, "$1");
}

/** Safely parses existing configuration files (supports empty files and JSONC). */
export function parseConfigFile(content: string, filePath: string): Record<string, unknown> {
  const trimmed = content.trim();
  if (!trimmed) {
    return {};
  }
  const stripped = stripJsonComments(trimmed);
  try {
    const parsed = JSON.parse(stripped);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch (_e) {
    throw new Error(`Error parsing existing config file at ${filePath}. Overwriting is not safe.`);
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replaces the TOML table `[table]` (and its sub-tables such as `[table.env]`)
 * with `block`, or appends `block` when the table is missing. Never duplicates it.
 */
export function updateTomlTable(existing: string, table: string, block: string): string {
  const name = escapeRegExp(table);
  const regex = new RegExp(`(?<=^|\\n)\\[${name}\\][\\s\\S]*?(?=\\n\\[(?!${name}[.\\]])|$)`);
  const trimmed = block.trim();
  const match = regex.exec(existing);
  if (match) {
    const keepNewline = match[0].endsWith("\n") ? "\n" : "";
    const updated =
      existing.slice(0, match.index) +
      trimmed +
      keepNewline +
      existing.slice(match.index + match[0].length);
    return updated.endsWith("\n") ? updated : `${updated}\n`;
  }
  return `${existing.trim() ? `${existing.trimEnd()}\n\n` : ""}${trimmed}\n`;
}

/** Updates or inserts the [mcp_servers.nodes2cloud] section in Codex TOML without duplicating tables. */
export function updateCodexToml(existing: string, newBlock: string): string {
  return updateTomlTable(existing, `mcp_servers.${MCP_SERVER_NAME}`, newBlock);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Sets `value` at `keyPath`, creating intermediate objects. Each element is one
 * literal key: `["amp.mcpServers", "x"]` sets `target["amp.mcpServers"].x`.
 */
export function setAtKeyPath(
  target: Record<string, unknown>,
  keyPath: string[],
  value: unknown,
): Record<string, unknown> {
  if (keyPath.length === 0) throw new Error("Empty key path.");
  let node = target;
  for (const key of keyPath.slice(0, -1)) {
    if (!isPlainObject(node[key])) node[key] = {};
    node = node[key] as Record<string, unknown>;
  }
  node[keyPath[keyPath.length - 1] as string] = value;
  return target;
}

export interface PathContext {
  home: string;
  cwd: string;
  appData?: string;
}

/**
 * Turns a registry path into an absolute one: `~` is the home directory,
 * `%APPDATA%` and `%USERPROFILE%` are the Windows folders, anything else
 * relative is relative to the current directory.
 */
export function resolveConfigPath(
  location: string,
  ctx: PathContext = { home: os.homedir(), cwd: process.cwd(), appData: process.env.APPDATA },
): string {
  const p = location.replace(/[\\/]+/g, path.sep);
  if (p === "~" || p.startsWith(`~${path.sep}`)) return path.join(ctx.home, p.slice(1));
  const appData = /^%APPDATA%/i.exec(p);
  if (appData) {
    const base = ctx.appData || path.join(ctx.home, "AppData", "Roaming");
    return path.join(base, p.slice(appData[0].length));
  }
  const profile = /^%USERPROFILE%/i.exec(p);
  if (profile) return path.join(ctx.home, p.slice(profile[0].length));
  return path.resolve(ctx.cwd, p);
}

export function currentOs(platform: NodeJS.Platform = process.platform): OsName {
  if (platform === "win32") return "win";
  if (platform === "darwin") return "mac";
  return "linux";
}

function locationMatches(location: ConfigLocation, osName: OsName, scope?: Scope): boolean {
  return (!scope || location.scope === scope) && (!location.os || location.os.includes(osName));
}

/** A config step the installer can merge into: JSON or TOML, with a key path. */
function isWritable(step: SetupStep): step is ConfigStep {
  return (
    step.kind === "config" &&
    (step.target.format === "json" || step.target.format === "toml") &&
    step.target.keyPath.length > 0
  );
}

/** The first writable config step with a location for this scope and OS. */
export function findWritable(
  steps: SetupStep[],
  scope: Scope,
  osName: OsName,
): { step: ConfigStep; location: ConfigLocation } | undefined {
  for (const step of steps) {
    if (!isWritable(step)) continue;
    const location = step.target.locations.find((loc) => locationMatches(loc, osName, scope));
    if (location) return { step, location };
  }
  return undefined;
}

/** `user` when a writable step has a user location on this OS, else `project`, else none. */
export function defaultScope(steps: SetupStep[], osName: OsName): Scope | undefined {
  if (findWritable(steps, "user", osName)) return "user";
  if (findWritable(steps, "project", osName)) return "project";
  return undefined;
}

/**
 * Why `token` can't be a Nodes2Cloud Personal Access Token, or undefined when it can.
 * Never quotes the token: the message may end up in a terminal log or CI output.
 */
export function tokenProblem(token: string): string | undefined {
  if (TOKEN_PATTERN.test(token)) return undefined;
  if (!token.startsWith(TOKEN_PREFIX)) return `It must start with ${TOKEN_PREFIX}.`;
  if (/\.\.\.|…|[<>{}[\]]|your|token|x{4,}/i.test(token.slice(TOKEN_PREFIX.length))) {
    return "It looks like the placeholder from the docs, not a real token.";
  }
  return `A token is ${TOKEN_PREFIX} followed by 32 hexadecimal characters (0-9, a-f).`;
}

/** OAuth when the client can do it and no token was given; a given token wins if usable. */
export function chooseMode(
  client: McpClient,
  hasToken: boolean,
  forced?: AuthMode,
): AuthMode | undefined {
  if (forced && client.setup[forced]) return forced;
  if (hasToken && client.setup.token) return "token";
  if (client.setup.oauth) return "oauth";
  if (client.setup.token) return "token";
  return undefined;
}

// --- CLI -------------------------------------------------------------------------

function getArg(argv: string[], flags: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    for (const flag of flags) {
      if (arg === flag && i + 1 < argv.length) return argv[i + 1];
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

/** The numbered choices of the installer's first version, kept so old docs still work. */
const LEGACY_CHOICES: Record<string, { id: string; scope?: Scope; mode?: AuthMode }> = {
  // Claude Desktop's config file only runs local servers: token + stdio proxy.
  "1": { id: "claude", mode: "token" },
  "2": { id: "claude-code" },
  "3": { id: "antigravity" },
  "4": { id: "cursor", scope: "project" },
  "5": { id: "windsurf-cascade" },
  "6": { id: "zed" },
  "7": { id: "codex" },
  "8": { id: "vscode", scope: "user" },
  "9": { id: "vscode", scope: "project" },
  "10": { id: "opencode" },
};
const LEGACY_GENERIC = "11";

interface Prompter {
  question: (q: string) => Promise<string>;
  /** Like `question`, but a terminal doesn't echo what's typed (for the token). */
  secret: (q: string) => Promise<string>;
  close: () => void;
}

/** Lazily opens readline; a closed or empty stdin answers "" instead of hanging. */
function createPrompter(): Prompter {
  let rl: readline.Interface | undefined;
  let closed = false;
  let muted = false;
  const prompter: Prompter = {
    question(q) {
      if (closed) return Promise.resolve("");
      if (!rl) {
        rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.on("close", () => {
          closed = true;
        });
        // While muted, echo nothing but the prompt itself (readline writes it before muting).
        const internal = rl as unknown as { _writeToOutput?: (s: string) => void };
        const original = internal._writeToOutput;
        if (typeof original === "function") {
          const write = original.bind(rl);
          internal._writeToOutput = (text: string) => {
            if (!muted || text.includes("\n")) write(muted ? "\n" : text);
          };
        }
      }
      const current = rl;
      return new Promise((resolve) => {
        const onClose = () => {
          process.stdout.write("\n");
          resolve("");
        };
        current.once("close", onClose);
        current.question(q, (answer) => {
          current.off("close", onClose);
          muted = false;
          resolve(answer);
        });
        if (muted) process.stdout.write(q);
      });
    },
    async secret(q) {
      if (!process.stdin.isTTY) return prompter.question(q);
      muted = true;
      try {
        return await prompter.question(q);
      } finally {
        muted = false;
      }
    },
    close() {
      rl?.close();
      rl = undefined;
    },
  };
  return prompter;
}

interface Options {
  osName: OsName;
  url: string;
  token?: string;
}

/** Steps rendered with a placeholder token, to inspect what a client can do. */
function previewSteps(client: McpClient, mode: AuthMode, opts: Options): SetupStep[] {
  return buildSetup(client, mode, setupContext({ url: opts.url, os: opts.osName }));
}

/** Where `install --client <id>` would write, or undefined when it only prints steps. */
function installTarget(client: McpClient, opts: Options): ConfigLocation | undefined {
  const mode = chooseMode(client, Boolean(opts.token));
  if (!mode) return undefined;
  const steps = previewSteps(client, mode, opts);
  const scope = defaultScope(steps, opts.osName);
  return scope ? findWritable(steps, scope, opts.osName)?.location : undefined;
}

function shownLocations(locations: ConfigLocation[], osName: OsName): ConfigLocation[] {
  const forOs = locations.filter((loc) => locationMatches(loc, osName));
  return forOs.length > 0 ? forOs : locations;
}

function printStep(step: SetupStep, n: number, osName: OsName): void {
  console.log(`${n}. ${step.label}`);
  switch (step.kind) {
    case "link":
      console.log(`   ${step.href}`);
      break;
    case "command":
      console.log(`   ${step.command}`);
      break;
    case "steps":
      step.steps.forEach((line, i) => {
        console.log(`   ${i + 1}) ${line}`);
      });
      break;
    case "config":
      for (const loc of shownLocations(step.target.locations, osName)) {
        console.log(`   File: ${loc.path} (${loc.scope})`);
      }
      console.log(`\n${step.content}`);
      break;
    case "code":
      console.log(`\n${step.code}`);
      break;
  }
  console.log("");
}

function printNotes(client: McpClient): void {
  if (!client.notes?.length) return;
  console.log("Notes:");
  for (const note of client.notes) console.log(`- ${note}`);
}

function modeLine(mode: AuthMode): string {
  return mode === "oauth"
    ? "signs in through your browser, no token needed"
    : "uses your Personal Access Token";
}

function printList(opts: Options): void {
  const clients = listedClients();
  const width = Math.max(...clients.map((c) => c.id.length)) + 2;
  const labelWidth = Math.max(...clients.map((c) => c.label.length)) + 2;
  const writes: string[] = [];
  const prints: string[] = [];
  for (const client of clients) {
    const target = installTarget(client, opts);
    const line = `  ${client.id.padEnd(width)}${client.label.padEnd(labelWidth)}`;
    if (target) writes.push(`${line}${target.path}`);
    else prints.push(line.trimEnd());
  }
  console.log("Pass one of these ids to --client.\n");
  console.log("Writes the config file:");
  for (const line of writes) console.log(line);
  console.log("\nPrints the setup steps:");
  for (const line of prints) console.log(line);
  console.log(
    `\nClients that support it sign in through the browser (OAuth). Pass --key ${TOKEN_PREFIX}... to use a token instead.`,
  );
  console.log("The numbers 1-11 from earlier versions still work.");
}

type Selection = { client: McpClient } | { generic: true } | { error: string };

async function chooseFromMenu(prompter: Prompter, opts: Options): Promise<Selection> {
  const installable = listedClients().filter((client) => installTarget(client, opts));
  console.log("Select your MCP client:");
  installable.forEach((client, i) => {
    console.log(`  ${String(i + 1).padStart(2)}. ${client.label} (${client.id})`);
  });
  const other = installable.length + 1;
  console.log(`  ${String(other).padStart(2)}. Other — print config only`);
  console.log("  (Or type any id from --list.)");
  const answer = (await prompter.question("Choice: ")).trim();
  if (!answer) return { error: "No client selected. Pass --client <id>; --list shows the ids." };
  if (/^\d+$/.test(answer)) {
    const n = Number(answer);
    if (n === other) return { generic: true };
    const client = installable[n - 1];
    return client ? { client } : { error: `Invalid choice: ${answer}` };
  }
  const client = findClient(answer);
  return client ? { client } : { error: `Unknown client "${answer}". Run with --list.` };
}

async function resolveToken(
  prompter: Prompter,
  supplied: string | undefined,
  interactive: boolean,
): Promise<string | undefined> {
  if (!supplied && !interactive) {
    // An agent or a CI job runs this with no terminal: a prompt would read an empty stdin and
    // look like success to whoever runs it. Fail loudly instead, before anything is written.
    console.error(
      [
        "No Personal Access Token, and no terminal to ask for one. Nothing was written.",
        `Set N2C_API_KEY (or pass --key ${TOKEN_PREFIX}...) and run again.`,
        TOKEN_HELP,
        "Run with --list to see which clients sign in through the browser.",
      ].join("\n"),
    );
    return undefined;
  }
  const token = (supplied || (await prompter.secret(TOKEN_PROMPT))).trim();
  if (!token) {
    console.error(`No token entered. Nothing was written.\n${TOKEN_HELP}`);
    return undefined;
  }
  const problem = tokenProblem(token);
  if (problem) {
    console.error(
      `That is not a Nodes2Cloud Personal Access Token. ${problem} Nothing was written.\n${TOKEN_HELP}`,
    );
    return undefined;
  }
  return token;
}

/** Why a token must not be written to the project-scope `filePath`, or undefined when it may. */
function projectTokenRefusal(filePath: string): string | undefined {
  if (!staysInside(process.cwd(), filePath)) {
    return "a symlink points it outside this project, so the token would land somewhere the project chose.";
  }
  switch (gitIgnoreStatus(filePath)) {
    case "tracked-or-unignored":
      return "it is inside a git repository and not ignored, so it could be committed.";
    case "unknown":
      return "it is inside a git repository and git could not confirm the file is ignored (is git installed?), so it could be committed.";
    default:
      return undefined;
  }
}

/**
 * Replaces `filePath` with `output` without the token ever sitting in a file other users can
 * read: the content goes into a new file created with mode 0600, which is then renamed over the
 * target. A descriptor someone opened on the old file keeps seeing only the old content. A target
 * that is a symlink (a dotfiles setup) is followed, so the link itself stays in place.
 */
function writePrivateFile(filePath: string, output: string): void {
  let target = filePath;
  try {
    target = fs.realpathSync(filePath);
  } catch {
    // Doesn't exist yet: create it where asked.
  }
  const temp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`,
  );
  fs.writeFileSync(temp, output, { mode: 0o600, flag: "wx" });
  try {
    fs.chmodSync(temp, 0o600); // the umask can only remove bits, but be explicit
    fs.renameSync(temp, target);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

function writeConfig(step: ConfigStep, filePath: string, restrict: boolean): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, ...(restrict ? { mode: 0o700 } : {}) });
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf-8") : "";
  let output: string;
  if (step.target.format === "toml") {
    output = updateTomlTable(existing, step.target.keyPath.join("."), step.content);
  } else {
    const config = parseConfigFile(existing, filePath);
    setAtKeyPath(config, step.target.keyPath, step.target.entry);
    output = `${toJson(config)}\n`;
  }
  // The file holds a token in plain text: readable by the user only, from its first byte.
  if (restrict) writePrivateFile(filePath, output);
  else fs.writeFileSync(filePath, output);
}

async function install(
  argv: string[],
  prompter: Prompter,
  interactive: boolean = Boolean(process.stdin.isTTY),
): Promise<number> {
  const osName = currentOs();
  const isPrint = argv.includes("--print") || argv.includes("--dry-run");

  const envName = (getArg(argv, ["--env"]) || "production").toLowerCase();
  if (!Object.hasOwn(MCP_ENDPOINTS, envName)) {
    console.error(`Unknown --env "${envName}". Use production, staging or local.`);
    return 1;
  }
  const url = getArg(argv, ["--endpoint"])?.trim() || MCP_ENDPOINTS[envName as McpEnvironment];
  // OAuth tokens travel to the same URL, so this holds for every auth mode.
  const problem = endpointProblem(url);
  if (problem) {
    console.error(`Refusing --endpoint ${problem}`);
    return 1;
  }
  if (!isNodes2CloudHost(url)) {
    console.log(`Note: ${url} is not a Nodes2Cloud host; your client will sign in to it.\n`);
  }

  const scopeArg = getArg(argv, ["--scope"])?.trim().toLowerCase();
  if (scopeArg && scopeArg !== "user" && scopeArg !== "project") {
    console.error(`Unknown --scope "${scopeArg}". Use user or project.`);
    return 1;
  }

  const argvToken = getArg(argv, ["--token", "--key"])?.trim() || undefined;
  if (argvToken) {
    console.log(
      "Note: a token passed with --key/--token stays in your shell history. Next time, set N2C_API_KEY or paste it at the prompt.\n",
    );
  }
  if (!argvToken && !process.env.N2C_API_KEY && process.env.N2C_SESSION_TOKEN) {
    console.log(
      "Note: N2C_SESSION_TOKEN is no longer supported. Use a Personal Access Token (N2C_API_KEY).\n",
    );
  }
  const suppliedToken = argvToken || process.env.N2C_API_KEY?.trim() || undefined;
  const opts: Options = { osName, url, token: suppliedToken };

  if (argv.includes("--list")) {
    printList(opts);
    return 0;
  }

  // 1. Which client.
  const choice = getArg(argv, ["--client", "-c"])?.trim();
  let legacy: (typeof LEGACY_CHOICES)[string] | undefined;
  let selection: Selection;
  if (!choice) {
    selection = await chooseFromMenu(prompter, opts);
  } else if (choice === LEGACY_GENERIC) {
    selection = { generic: true };
  } else {
    legacy = LEGACY_CHOICES[choice];
    const client = findClient(legacy ? legacy.id : choice);
    selection = client
      ? { client }
      : { error: `Unknown client "${choice}". Run with --list to see the ids.` };
  }
  if ("error" in selection) {
    console.error(selection.error);
    return 1;
  }

  // 2. Generic stdio proxy entry: always a token, always printed.
  if ("generic" in selection) {
    const token = await resolveToken(prompter, suppliedToken, interactive);
    if (!token) return 1;
    const ctx = setupContext({ url, token, os: osName });
    console.log("\nAdd the following configuration to your client:\n");
    console.log(toJson(wrapAt(["mcpServers", ctx.name], proxyEntry(ctx))));
    return 0;
  }

  // 3. Auth mode, and a token only when that mode needs one.
  const { client } = selection;
  const mode = chooseMode(client, Boolean(suppliedToken), legacy?.mode);
  if (!mode) {
    console.error(`${client.label} has no setup.`);
    return 1;
  }
  let token: string | undefined;
  if (mode === "token") {
    token = await resolveToken(prompter, suppliedToken, interactive);
    if (!token) return 1;
  } else if (suppliedToken) {
    console.log(`${client.label} can't use a token here; it signs in through the browser.\n`);
  }

  const ctx = setupContext({ url, os: osName, ...(token ? { token } : {}) });
  const steps = buildSetup(client, mode, ctx);

  // 4. Where to write, if anywhere.
  const requestedScope = (scopeArg as Scope | undefined) ?? legacy?.scope;
  const scope = requestedScope ?? defaultScope(steps, osName);
  const writable = scope ? findWritable(steps, scope, osName) : undefined;

  if (isPrint || !writable) {
    if (!isPrint && requestedScope && defaultScope(steps, osName)) {
      console.log(
        `${client.label} has no ${requestedScope}-scope config file on this OS, so here are its setup steps.\n`,
      );
    }
    console.log(`${client.label} (${modeLine(mode)}):\n`);
    steps.forEach((step, i) => {
      printStep(step, i + 1, osName);
    });
    printNotes(client);
    return 0;
  }

  const filePath = resolveConfigPath(writable.location.path);
  // A token in a project file is one `git add .` away from a public repo, so require git to
  // ignore that file first (or an explicit override). When git can't answer inside a repository,
  // or a symlink takes the file out of the project, refuse too: never fail open.
  const projectTokenProblem =
    mode === "token" &&
    writable.location.scope === "project" &&
    !argv.includes("--allow-project-token")
      ? projectTokenRefusal(filePath)
      : undefined;
  if (projectTokenProblem) {
    const userScope = findWritable(steps, "user", osName);
    console.error(
      [
        `Not writing your token to ${filePath}: ${projectTokenProblem}`,
        "Instead, either:",
        ...(userScope ? ["  - install for your user: add --scope user"] : []),
        ...(client.setup.oauth
          ? [
              `  - sign in through the browser: run again without --key (${client.label} supports OAuth)`,
            ]
          : []),
        `  - add ${path.relative(process.cwd(), filePath) || filePath} to .gitignore, then run again`,
        "  - or pass --allow-project-token if you are sure",
      ].join("\n"),
    );
    return 1;
  }
  writeConfig(writable.step, filePath, mode === "token");
  console.log(
    `Installed ${ctx.name} for ${client.label} in ${filePath} (${writable.location.scope} scope).`,
  );

  if (mode === "oauth") {
    console.log(`\nNext: open ${client.label} and approve the browser sign-in when it connects.`);
    const index = steps.indexOf(writable.step);
    const followUps = steps.filter(
      (step, i) =>
        step.kind !== "config" &&
        step.kind !== "link" &&
        (i > index || /sign in/i.test(step.label)),
    );
    if (followUps.length > 0) {
      console.log("");
      followUps.forEach((step, i) => {
        printStep(step, i + 1, osName);
      });
    }
  } else {
    console.log(`\nRestart ${client.label} (or reload its MCP servers) to pick up the change.`);
    console.log(
      "The token is stored in plain text in that file, which is now readable only by you.",
    );
    if (writable.location.scope === "project") {
      console.log("The file is inside your project: keep it out of version control.");
    }
  }
  if (client.notes?.length) console.log("");
  printNotes(client);
  return 0;
}

export async function runInstall(argv: string[] = process.argv.slice(2)): Promise<void> {
  console.log("Nodes2Cloud MCP Installer\n=========================\n");
  const prompter = createPrompter();
  try {
    // Set the code instead of calling process.exit so piped stdout flushes fully.
    process.exitCode = await install(argv, prompter);
  } catch (err: unknown) {
    console.error(`Failed to install: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  } finally {
    prompter.close();
  }
}
