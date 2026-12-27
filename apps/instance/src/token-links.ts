// The Create token links: Cloudflare's account token page, opened with every permission the token needs filled in.
// The page takes no zones or expiry from a link, so the person picks the zones on it.
// Permissions are named by Cloudflare's permission group IDs, which its page always resolves; short names it does not know are dropped.

// What the running instance uses.
const KEYS = [
  { key: "e086da7e2179491d91ee5f35b3ca210a", type: "edit" }, // Workers Scripts Write
  { key: "c1fde68c7bcc44588cbb6ddbc16d6480", type: "read" }, // Account Settings Read
  { key: "1e13c5124ca64b72b1969a67e8829049", type: "edit" }, // Access: Apps and Policies Write
  { key: "721b2f51fba74871bd361de65aeb7e03", type: "edit" }, // Hyperdrive Write
  { key: "bf7481a1826f439697cb59a20b22293e", type: "edit" }, // Workers R2 Storage Write
  { key: "cfd39eebc07c4e3ea849e4b3d2644637", type: "read" }, // Workers Containers Read
  { key: "c8fed203ed3043cba015a93ad1616f1f", type: "read" }, // Zone Read
  { key: "4755a26eedb94da69e1066d98aa820be", type: "edit" }, // DNS Write
  { key: "28f4b596e7d643029c524985477ae49a", type: "edit" }, // Workers Routes Write
];

// What only reserving uses, to switch Cloudflare Access on and set up its sign-in.
const SETUP_KEYS = [{ key: "bfe0d8686a584fa680f4c53b5eb0de6d", type: "edit" }]; // Access: Organizations, Identity Providers, and Groups Write

const tokenUrl = (keys: { key: string; type: string }[], name: string) =>
  `https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=${encodeURIComponent(JSON.stringify(keys))}&name=${encodeURIComponent(name)}`;

// The token the instance runs with, and the one that reserves it, which that one replaces once it is claimed.
export const TOKEN_URL = tokenUrl(KEYS, "platform-running");
export const SETUP_TOKEN_URL = tokenUrl([...KEYS, ...SETUP_KEYS], "platform-setup");
