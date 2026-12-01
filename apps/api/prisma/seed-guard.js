// The seed creates sample accounts with known passwords, so it may only ever touch a database on this
// computer.
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function assertLocalSeedTarget(env = process.env) {
  const refuse = (why) => {
    throw new Error(`Seed refused: ${why}. It runs only against a database on this computer.`);
  };
  if (env.NODE_ENV === "production") refuse("NODE_ENV is production");
  const targets = [env.DATABASE_URL, env.DIRECT_URL].filter(Boolean);
  if (!env.DATABASE_URL) refuse("DATABASE_URL is not set");
  for (const target of targets) {
    let url;
    try {
      url = new URL(target);
    } catch {
      refuse("a database address could not be read");
    }
    // A "host" query parameter overrides the address in the connection string.
    if (!LOCAL_HOSTS.has(url.hostname) || url.searchParams.has("host")) refuse("the database is not local");
  }
}
