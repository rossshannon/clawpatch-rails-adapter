import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathExists } from "../fs.js";
import { partitionFileGroups } from "./grouping.js";
import { isSafeDirectory, isSafeFile, nearbyTests, shouldSkip, walk } from "./shared.js";
import { FeatureSeed, SeedFileRef, SeedTestRef } from "./types.js";

type RailsSourceGroup = {
  label: string;
  files: string[];
  kind: FeatureSeed["kind"];
};

const RAILS_SOURCE_DIRS: Array<{
  dir: string;
  kind: FeatureSeed["kind"];
  trustBoundaries: FeatureSeed["trustBoundaries"];
  label: string;
}> = [
  {
    dir: "app/models",
    kind: "service",
    label: "model",
    trustBoundaries: ["database", "serialization"],
  },
  {
    dir: "app/controllers",
    kind: "route",
    label: "controller",
    trustBoundaries: ["network", "user-input", "auth", "filesystem"],
  },
  {
    dir: "app/services",
    kind: "service",
    label: "service",
    trustBoundaries: ["database", "external-api", "serialization"],
  },
  {
    dir: "app/jobs",
    kind: "job",
    label: "job",
    trustBoundaries: ["database", "concurrency", "external-api"],
  },
  {
    dir: "app/mailers",
    kind: "service",
    label: "mailer",
    trustBoundaries: ["external-api", "secrets", "serialization"],
  },
  {
    dir: "app/policies",
    kind: "service",
    label: "policy",
    trustBoundaries: ["database", "auth", "permissions"],
  },
  {
    dir: "app/validators",
    kind: "library",
    label: "validator",
    trustBoundaries: ["database", "serialization"],
  },
  {
    dir: "app/decorators",
    kind: "library",
    label: "decorator",
    trustBoundaries: ["serialization", "user-input"],
  },
  { dir: "app/queries", kind: "service", label: "query", trustBoundaries: ["database"] },
  {
    dir: "app/forms",
    kind: "service",
    label: "form",
    trustBoundaries: ["network", "user-input", "database"],
  },
  {
    dir: "app/channels",
    kind: "route",
    label: "channel",
    trustBoundaries: ["network", "user-input", "auth"],
  },
  {
    dir: "app/javascript",
    kind: "ui-flow",
    label: "frontend",
    trustBoundaries: ["network", "user-input"],
  },
];

const MAX_OWNED_FILES = 12;
const MAX_TESTS = 8;

export async function railsSeeds(root: string): Promise<FeatureSeed[]> {
  if (!(await isRailsProject(root))) {
    return [];
  }

  const seeds: FeatureSeed[] = [];
  const testCommand = await railsTestCommand(root);
  const testPrefixes = ["spec/"];

  // 1. Gemfile + Gemfile.lock as package manifest
  seeds.push(await gemfileSeed(root, testCommand));

  // 2. Rake tasks as CLI commands
  seeds.push(...(await rakeTaskSeeds(root, testCommand)));

  // 3. Rails source groups (models, controllers, services, etc.)
  for (const { dir, kind, label, trustBoundaries } of RAILS_SOURCE_DIRS) {
    const groupSeeds = await railsSourceGroupSeeds(
      root,
      dir,
      kind,
      label,
      trustBoundaries,
      testCommand,
      testPrefixes,
    );
    seeds.push(...groupSeeds);
  }

  // 4. Config files
  seeds.push(...(await railsConfigSeeds(root)));

  // 5. DB migrations
  seeds.push(...(await railsMigrationSeeds(root, testCommand)));

  // 6. Lib directory (excluding tasks)
  seeds.push(...(await railsLibSeeds(root, testCommand, testPrefixes)));

  // 7. View directory
  seeds.push(...(await railsViewSeeds(root)));

  return seeds;
}

async function isRailsProject(root: string): Promise<boolean> {
  return (
    (await pathExists(join(root, "Gemfile"))) &&
    ((await pathExists(join(root, "config/environment.rb"))) ||
      (await pathExists(join(root, "config/application.rb"))))
  );
}

async function railsTestCommand(root: string): Promise<string | null> {
  const rspecPath = join(root, ".rspec");
  if (await pathExists(rspecPath)) {
    const content = await readFile(rspecPath, "utf8");
    const options = content
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"))
      .join(" ");
    return options === "" ? "bundle exec rspec" : `bundle exec rspec ${options}`;
  }
  return "bundle exec rspec";
}

async function gemfileSeed(root: string, testCommand: string | null): Promise<FeatureSeed> {
  const gemfileLockPath = join(root, "Gemfile.lock");
  const ownedFiles: SeedFileRef[] = [{ path: "Gemfile", reason: "Ruby gem manifest" }];
  if (await pathExists(gemfileLockPath)) {
    ownedFiles.push({ path: "Gemfile.lock", reason: "locked gem versions" });
  }

  const contextFiles: SeedFileRef[] = [];
  if (await pathExists(join(root, ".rubocop.yml"))) {
    contextFiles.push({ path: ".rubocop.yml", reason: "Ruby linter config" });
  }
  if (await pathExists(join(root, ".rspec"))) {
    contextFiles.push({ path: ".rspec", reason: "RSpec CLI options" });
  }

  return {
    title: "Ruby gem manifest",
    summary: "Ruby gem manifest and locked versions in Gemfile / Gemfile.lock.",
    kind: "config",
    source: "rails-gemfile",
    confidence: "high",
    entryPath: "Gemfile",
    symbol: null,
    route: null,
    command: null,
    ownedFiles,
    contextFiles,
    tags: ["ruby", "gemfile", "rails"],
    trustBoundaries: ["filesystem"],
    skipNearbyTests: true,
  };
}

async function rakeTaskSeeds(root: string, testCommand: string | null): Promise<FeatureSeed[]> {
  const seeds: FeatureSeed[] = [];
  const rakefilePath = "Rakefile";
  if (!(await isSafeFile(root, join(root, rakefilePath)))) {
    return [];
  }

  // Discover rake tasks by reading Rakefile and lib/tasks/*.rake
  const taskFiles: string[] = [rakefilePath];
  const tasksDir = join(root, "lib/tasks");
  if (await isSafeDirectory(root, tasksDir)) {
    const entries = await readdir(tasksDir);
    for (const entry of entries) {
      if (entry.endsWith(".rake")) {
        taskFiles.push(join("lib/tasks", entry));
      }
    }
  }

  // Create a seed for the Rakefile itself as infrastructure
  seeds.push({
    title: "Rake tasks",
    summary: `Rake build tool tasks defined in Rakefile and ${taskFiles.length - 1} task files.`,
    kind: "cli-command",
    source: "rails-rake",
    confidence: "medium",
    entryPath: rakefilePath,
    symbol: null,
    route: null,
    command: null,
    ownedFiles: taskFiles.map((path) => ({ path, reason: "rake task file" })),
    contextFiles: [],
    tags: ["ruby", "rails", "rake"],
    trustBoundaries: ["process-exec", "filesystem", "database"],
    skipNearbyTests: true,
  });

  return seeds;
}

async function railsSourceGroupSeeds(
  root: string,
  sourceRoot: string,
  kind: FeatureSeed["kind"],
  label: string,
  trustBoundaries: FeatureSeed["trustBoundaries"],
  testCommand: string | null,
  testPrefixes: string[],
): Promise<FeatureSeed[]> {
  const fullPath = join(root, sourceRoot);
  if (!(await isSafeDirectory(root, fullPath))) {
    return [];
  }

  const allFiles = (await walk(root, [sourceRoot])).filter((path) =>
    isReviewableRailsSourceFile(sourceRoot, path),
  );
  if (allFiles.length === 0) {
    return [];
  }

  const seeds: FeatureSeed[] = [];
  const groups = partitionFileGroups(sourceRoot, allFiles, MAX_OWNED_FILES);

  for (const group of groups) {
    const tests = await collectRailsTests(root, group.files, testCommand, testPrefixes);
    seeds.push({
      title: `Rails ${label} ${group.label}`,
      summary:
        group.files.length === 1
          ? `Rails ${label} file ${group.files[0]}.`
          : `Rails ${label} group ${group.label} with ${group.files.length} files.`,
      kind,
      source: `rails-${label}`,
      confidence: "medium",
      entryPath: group.files[0] ?? group.label,
      symbol: null,
      route: null,
      command: null,
      ownedFiles: group.files.map((path) => ({ path, reason: `${label} source file` })),
      contextFiles: tests.map((test) => ({ path: test.path, reason: "nearby test" })),
      tests,
      tags: ["rails", "ruby", label, kind],
      trustBoundaries,
      testCommand,
      testPrefixes,
      skipNearbyTests: false,
    });
  }

  return seeds;
}

async function collectRailsTests(
  root: string,
  ownedFiles: string[],
  testCommand: string | null,
  testPrefixes: string[],
): Promise<SeedTestRef[]> {
  const tests: SeedTestRef[] = [];
  for (const file of ownedFiles.slice(0, 3)) {
    tests.push(...(await nearbyRailsTests(root, file, testCommand, testPrefixes)));
  }
  return uniqueTests(tests).slice(0, MAX_TESTS);
}

async function nearbyRailsTests(
  root: string,
  entryPath: string,
  testCommand: string | null,
  testPrefixes: string[],
): Promise<SeedTestRef[]> {
  const stem = basename(entryPath, ".rb");
  const candidates = railsSpecCandidates(entryPath);
  const found: SeedTestRef[] = [];
  for (const candidate of candidates) {
    if (await isSafeFile(root, join(root, candidate))) {
      found.push({ path: candidate, command: testCommand });
    }
  }
  if (found.length > 0) {
    return found;
  }

  const searchPrefixes = testPrefixes.length === 0 ? ["spec/"] : testPrefixes;
  const specFiles = (await walk(root, searchPrefixes)).filter(
    (path) =>
      path.endsWith("_spec.rb") &&
      (path.includes(stem) || path.includes(entryPathToSpecStem(entryPath))),
  );
  return specFiles.slice(0, 3).map((path) => ({ path, command: testCommand }));
}

function railsSpecCandidates(entryPath: string): string[] {
  const withoutApp = entryPath.replace(/^app\//u, "");
  const relativeSpec = withoutApp.replace(/\.rb$/u, "_spec.rb");
  const candidates = [`spec/${relativeSpec}`];
  if (entryPath.startsWith("lib/")) {
    candidates.push(entryPath.replace(/^lib\//u, "spec/lib/").replace(/\.rb$/u, "_spec.rb"));
  }
  if (entryPath.startsWith("app/controllers/")) {
    candidates.push(
      entryPath
        .replace(/^app\/controllers\//u, "spec/requests/")
        .replace(/_controller\.rb$/u, "_spec.rb"),
    );
  }
  return candidates;
}

function entryPathToSpecStem(entryPath: string): string {
  return entryPath.replace(/^app\//u, "").replace(/\.rb$/u, "");
}

function uniqueTests(tests: SeedTestRef[]): SeedTestRef[] {
  const seen = new Set<string>();
  const output: SeedTestRef[] = [];
  for (const test of tests) {
    if (seen.has(test.path)) {
      continue;
    }
    seen.add(test.path);
    output.push(test);
  }
  return output;
}

async function railsConfigSeeds(root: string): Promise<FeatureSeed[]> {
  const seeds: FeatureSeed[] = [];
  const candidates = [
    "config/routes.rb",
    "config/application.rb",
    "config/environment.rb",
    "config/environments/production.rb",
    "config/environments/development.rb",
    "config/environments/test.rb",
    "config/routes/admin.rb",
    "config/routes/slack.rb",
  ];

  for (const candidate of candidates) {
    const fullPath = join(root, candidate);
    if (await isSafeFile(root, fullPath)) {
      seeds.push({
        title: `Rails config ${candidate}`,
        summary: `Rails configuration file ${candidate}.`,
        kind: "config",
        source: "rails-config",
        confidence: "high",
        entryPath: candidate,
        symbol: null,
        route: null,
        command: null,
        ownedFiles: [{ path: candidate, reason: "Rails configuration file" }],
        contextFiles: [],
        tags: ["rails", "config"],
        trustBoundaries: ["process-exec", "filesystem", "database"],
        skipNearbyTests: true,
      });
    }
  }

  return seeds;
}

async function railsMigrationSeeds(
  root: string,
  testCommand: string | null,
): Promise<FeatureSeed[]> {
  const migrateDir = join(root, "db/migrate");
  if (!(await isSafeDirectory(root, migrateDir))) {
    return [];
  }

  const allFiles = (await walk(root, ["db/migrate"])).filter((path) => path.endsWith(".rb"));
  if (allFiles.length === 0) {
    return [];
  }

  const groups = partitionFileGroups("db/migrate", allFiles, MAX_OWNED_FILES);

  return groups.map((group) => ({
    title: `Rails migrations ${group.label}`,
    summary:
      group.files.length === 1
        ? `Rails migration ${group.files[0]}.`
        : `Rails migration group ${group.label} with ${group.files.length} migration files.`,
    kind: "infra",
    source: "rails-migrations",
    confidence: "medium",
    entryPath: group.files[0] ?? group.label,
    symbol: null,
    route: null,
    command: null,
    ownedFiles: group.files.map((path) => ({ path, reason: "migration file" })),
    contextFiles: [{ path: "db/schema.rb", reason: "current schema definition" }],
    tags: ["rails", "ruby", "database", "migrations"],
    trustBoundaries: ["database", "filesystem"],
    testCommand,
    testPrefixes: ["spec/"],
    skipNearbyTests: true,
  }));
}

async function railsLibSeeds(
  root: string,
  testCommand: string | null,
  testPrefixes: string[],
): Promise<FeatureSeed[]> {
  const seeds: FeatureSeed[] = [];
  const libDir = join(root, "lib");

  if (!(await isSafeDirectory(root, libDir))) {
    return [];
  }

  // lib/custom_cops/ as a special linter-extension seed
  const customCopsDir = join(root, "lib/custom_cops");
  if (await isSafeDirectory(root, customCopsDir)) {
    const copFiles = (await walk(root, ["lib/custom_cops"])).filter((path) => path.endsWith(".rb"));
    if (copFiles.length > 0) {
      const tests = await nearbyTests(root, "lib/custom_cops", testCommand, testPrefixes);
      seeds.push({
        title: "Rails custom RuboCop cops",
        summary: `Custom RuboCop cops in lib/custom_cops/ (${copFiles.length} files).`,
        kind: "infra",
        source: "rails-custom-cops",
        confidence: "high",
        entryPath: "lib/custom_cops",
        symbol: null,
        route: null,
        command: null,
        ownedFiles: copFiles.map((path) => ({ path, reason: "custom cop" })),
        contextFiles: [
          { path: ".rubocop.yml", reason: "RuboCop config (registers custom cops)" },
          ...tests.map((t) => ({ path: t.path, reason: "nearby test" })),
        ],
        tests: tests.map((t) => ({ path: t.path, command: t.command })),
        tags: ["rails", "ruby", "linter-extension", "rubocop"],
        trustBoundaries: ["process-exec", "filesystem"],
        testCommand,
        testPrefixes,
        skipNearbyTests: false,
      });
    }
  }

  // General lib/ seed (excluding tasks/ and custom_cops/)
  const libFiles = (await walk(root, ["lib"])).filter(
    (path) =>
      path.endsWith(".rb") &&
      !path.startsWith("lib/tasks/") &&
      !path.startsWith("lib/custom_cops/"),
  );

  if (libFiles.length > 0) {
    const groups = partitionFileGroups("lib", libFiles, MAX_OWNED_FILES);
    for (const group of groups) {
      const tests = await collectRailsTests(root, group.files, testCommand, testPrefixes);
      seeds.push({
        title: `Rails lib ${group.label}`,
        summary:
          group.files.length === 1
            ? `Rails lib file ${group.files[0]}.`
            : `Rails lib group ${group.label} with ${group.files.length} files.`,
        kind: "library",
        source: "rails-lib",
        confidence: "medium",
        entryPath: group.files[0] ?? group.label,
        symbol: null,
        route: null,
        command: null,
        ownedFiles: group.files.map((path) => ({ path, reason: "lib file" })),
        contextFiles: tests.map((t) => ({ path: t.path, reason: "nearby test" })),
        tests: tests.map((t) => ({ path: t.path, command: t.command })),
        tags: ["rails", "ruby", "library"],
        trustBoundaries: ["database", "filesystem"],
        testCommand,
        testPrefixes,
        skipNearbyTests: false,
      });
    }
  }

  return seeds;
}

async function railsViewSeeds(root: string): Promise<FeatureSeed[]> {
  const viewsDir = join(root, "app/views");
  if (!(await isSafeDirectory(root, viewsDir))) {
    return [];
  }

  const seeds: FeatureSeed[] = [];

  // Top-level view subdirectories as separate feature seeds
  let entries: string[] = [];
  try {
    entries = await readdir(viewsDir);
  } catch {
    return [];
  }

  for (const entry of entries) {
    const fullPath = join(viewsDir, entry);
    const info = await pathExists(fullPath);
    if (!info) continue;

    let isDir = false;
    try {
      const stat = await lstat(fullPath);
      isDir = stat.isDirectory();
    } catch {
      continue;
    }

    if (!isDir) continue;
    if (["layouts", "_partials", "shared"].includes(entry)) continue; // skip generic layout/partial dirs

    const viewFiles = (await walk(root, [`app/views/${entry}`])).filter(
      (path) => path.endsWith(".slim") || path.endsWith(".erb") || path.endsWith(".haml"),
    );

    if (viewFiles.length === 0) continue;

    const groups = partitionFileGroups(`app/views/${entry}`, viewFiles, MAX_OWNED_FILES);

    for (const group of groups) {
      seeds.push({
        title: `Rails views ${entry}/${group.label.split("/").pop() ?? entry}`,
        summary: `Rails ${entry} view templates (${viewFiles.length} template files).`,
        kind: "ui-flow",
        source: "rails-views",
        confidence: "medium",
        entryPath: group.files[0] ?? `app/views/${entry}`,
        symbol: null,
        route: null,
        command: null,
        ownedFiles: group.files.map((path) => ({ path, reason: "view template" })),
        contextFiles: [],
        tags: ["rails", "view", "slim", "templates"],
        trustBoundaries: ["filesystem", "serialization", "user-input"],
        skipNearbyTests: true,
      });
    }
  }

  return seeds;
}

function isReviewableRubyFile(path: string): boolean {
  return path.endsWith(".rb") && !isRubyTestPath(path) && !rubyShouldSkip(path);
}

function isReviewableRailsSourceFile(sourceRoot: string, path: string): boolean {
  if (sourceRoot === "app/javascript") {
    return isReviewableJavaScriptFile(path);
  }
  return isReviewableRubyFile(path);
}

function isReviewableJavaScriptFile(path: string): boolean {
  return (
    /\.(js|jsx|ts|tsx)$/u.test(path) &&
    !/\.(test|spec)\.(js|jsx|ts|tsx)$/u.test(path) &&
    !shouldSkip(path)
  );
}

function isRubyTestPath(path: string): boolean {
  return path.endsWith("_spec.rb") || path.endsWith("_test.rb");
}

function rubyShouldSkip(path: string): boolean {
  return (
    shouldSkip(path) ||
    /(^|\/)(db\/migrate|db\/schema\.rb|log\/|tmp\/|vendor\/|\.bundle\/)(\/|$)/u.test(path) ||
    /config\/environments\//.test(path)
  );
}
