export const PULL_REQUEST_FILE_KINDS = [
  { value: "tests", label: "Tests" },
  { value: "database", label: "Database" },
  { value: "generated", label: "Generated" },
] as const;

export type PullRequestFileKind = (typeof PULL_REQUEST_FILE_KINDS)[number]["value"];

const GENERATED = [
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock|go\.sum|flake\.lock|Podfile\.lock)$/,
  /(^|\/)(_generated|__generated__|generated|dist|vendor|node_modules)\//,
  /\.(gen|generated)\.[^/]+$/,
  /\.(snap|map|min\.js|min\.css|pb\.go)$/,
  /_pb2(_grpc)?\.py$/,
];
const TESTS = [
  /(^|\/)(__tests__|__mocks__|__fixtures__|tests?|specs?|e2e)\//,
  /[._-](test|spec)([._-][^/]*)?\.[^/.]+$/,
  /(^|\/)test_[^/]+\.py$/,
];
const DATABASE = [/(^|\/)(migrations?|migrate|drizzle|prisma)\//, /\.(sql|prisma)$/];

export function pullRequestFileKind(path: string): PullRequestFileKind | undefined {
  const matches = (patterns: RegExp[]) => patterns.some((pattern) => pattern.test(path));
  if (matches(GENERATED)) return "generated";
  if (matches(TESTS)) return "tests";
  return matches(DATABASE) ? "database" : undefined;
}
