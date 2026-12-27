// What the running version of the instance is: the commit it was built from, and the version of the
// build machine that belongs to it. The build writes it beside the pages (apps/instance/release.ts).

export const RELEASE_ASSET = "release.json";

export interface Release {
  // None when it was built outside git.
  commit?: string;
  machine: string;
}

export async function readRelease(assets: { fetch: (request: Request) => Promise<Response> }): Promise<Release> {
  const release = (await (await assets.fetch(new Request(`https://assets/${RELEASE_ASSET}`))).json()) as Release;
  if (!release.machine) throw new Error(`${RELEASE_ASSET} does not name the build machine`);
  return release;
}
