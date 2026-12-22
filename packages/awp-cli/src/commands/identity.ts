import { chmod, lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import bs58 from "bs58";
import { MANIFEST_PATH, type AgentCard } from "@agent-workspace/core";
import {
  atomicWriteFile,
  decodeWorkspaceText,
  keyPairFromPrivatePem,
  parseDocument,
  type AgentKeyPair,
} from "@agent-workspace/utils";
import { loadManifest } from "../lib/workspace.js";
import { requireWorkspaceRoot } from "../lib/cli-utils.js";
import { parseWorkspaceFile, writeWorkspaceFile } from "../lib/frontmatter.js";
import type { IdentityFrontmatter, SoulFrontmatter, WorkspaceFile } from "@agent-workspace/core";

/**
 * Generate a did:key identifier from an Ed25519 public key
 */
function generateDidKey(): { did: string; publicKeyMultibase: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");

  // Export raw public key bytes
  const pubKeyDer = publicKey.export({ type: "spki", format: "der" });
  // Ed25519 SPKI DER has 12 bytes of header, raw key is the last 32 bytes
  const rawPubKey = pubKeyDer.subarray(pubKeyDer.length - 32);

  // Multibase: 'z' prefix = base58btc
  // Multicodec: 0xed01 = Ed25519 public key
  const multicodecPrefix = Buffer.from([0xed, 0x01]);
  const fullKey = Buffer.concat([multicodecPrefix, rawPubKey]);

  // Proper base58btc encoding per did:key specification
  const encoded = bs58.encode(fullKey);
  const did = `did:key:z${encoded}`;
  const publicKeyMultibase = `z${encoded}`;

  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;

  return { did, publicKeyMultibase, privateKeyPem };
}

/**
 * Derive the did:key of an existing Ed25519 private key
 */
async function readExistingKey(keyPath: string): Promise<AgentKeyPair> {
  const pem = await readFile(keyPath, "utf-8");
  if (createPrivateKey(pem).asymmetricKeyType !== "ed25519") {
    throw new Error("Not an Ed25519 key");
  }
  return keyPairFromPrivatePem(pem);
}

export async function identityGenerateCommand(): Promise<void> {
  const root = await requireWorkspaceRoot();

  const manifest = await loadManifest(root);
  const keyPath = join(root, ".awp", "private-key.pem");
  // lstat, so that a symlink never leads to a file outside the workspace
  const keyStat = await lstat(keyPath).catch(() => null);

  if (keyStat?.isFile()) {
    // Older versions wrote the key world-readable
    try {
      await chmod(keyPath, 0o600);
    } catch {
      // Ignore chmod failures on filesystems that do not support POSIX permissions
    }
  }

  if (manifest.agent.did) {
    console.log(`Agent already has a DID: ${manifest.agent.did}`);
    console.log(
      "To regenerate, remove the 'did' field from .awp/workspace.json and IDENTITY.md and move .awp/private-key.pem away first."
    );
    return;
  }

  if (keyStat && !keyStat.isFile()) {
    console.error("Error: .awp/private-key.pem is a symbolic link or not a regular file.");
    process.exit(1);
  }

  let keyPair: Pick<AgentKeyPair, "did" | "publicKeyMultibase" | "privateKeyPem">;
  if (keyStat) {
    try {
      keyPair = await readExistingKey(keyPath);
    } catch {
      console.error("Error: .awp/private-key.pem is not a readable Ed25519 private key.");
      console.error("To generate a new identity, move it away first.");
      process.exit(1);
    }
  } else {
    console.log("Generating Ed25519 key pair...");
    keyPair = generateDidKey();
  }
  const { did, publicKeyMultibase, privateKeyPem } = keyPair;

  let identityFile: WorkspaceFile<IdentityFrontmatter> | null = null;
  const identityPath = join(root, "IDENTITY.md");
  let identityBytes: Buffer | null = null;
  try {
    identityBytes = await readFile(identityPath);
  } catch (err) {
    // A missing IDENTITY.md is reported below, when it cannot be updated
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (identityBytes) {
    // IDENTITY.md is rewritten below: only when it is what it is expected to be
    let problem: string | undefined;
    try {
      const { data, content } = parseDocument(decodeWorkspaceText(identityBytes));
      if (data.type !== "identity") {
        problem = "its frontmatter type is not \"identity\"";
      } else {
        identityFile = {
          frontmatter: data as unknown as IdentityFrontmatter,
          body: content,
          filePath: identityPath,
        };
      }
    } catch (err) {
      problem = (err instanceof Error ? err.message : String(err)).split("\n")[0].replace(/:$/, "");
    }
    if (problem) {
      console.error(
        `Error: IDENTITY.md exists but is not a readable AWP identity document (${problem}). Fix or move the file, then try again.`
      );
      process.exit(1);
    }
  }
  const identityDid = identityFile?.frontmatter.did;
  if (identityDid && identityDid !== did) {
    console.error(`Error: IDENTITY.md already has a different DID: ${identityDid}`);
    console.error(
      "Restore its private key to .awp/private-key.pem, or remove the 'did' field from IDENTITY.md first."
    );
    process.exit(1);
  }

  if (keyStat) {
    console.log("  Kept existing private key .awp/private-key.pem and restored its DID");
  } else {
    // Save private key first, so the workspace never records a DID without its key
    try {
      await writeFile(keyPath, privateKeyPem, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      console.error("Error: Private key .awp/private-key.pem already exists.");
      process.exit(1);
    }
    console.log(`  Saved private key to .awp/private-key.pem`);
  }

  // Update manifest (atomically, so a parallel run never reads a half-written one)
  manifest.agent.did = did;
  await atomicWriteFile(join(root, MANIFEST_PATH), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`  Updated ${MANIFEST_PATH}`);

  // Update IDENTITY.md frontmatter
  try {
    if (!identityFile) throw new Error("IDENTITY.md is not readable");
    identityFile.frontmatter.did = did;
    identityFile.frontmatter.lastModified = new Date().toISOString();
    await writeWorkspaceFile(identityFile);
    console.log("  Updated IDENTITY.md");
  } catch {
    console.log("  (Could not update IDENTITY.md — update manually)");
  }

  console.log("");
  console.log(`DID: ${did}`);
  console.log(`Public Key (multibase): ${publicKeyMultibase}`);
  console.log("");
  console.log("IMPORTANT: Add .awp/private-key.pem to .gitignore!");
}

export async function identityExportCommand(options: { format?: string }): Promise<void> {
  const root = await requireWorkspaceRoot();

  const manifest = await loadManifest(root);
  let identity: IdentityFrontmatter | null = null;

  try {
    const identityPath = join(root, "IDENTITY.md");
    const file = await parseWorkspaceFile<IdentityFrontmatter>(identityPath);
    identity = file.frontmatter;
  } catch {
    console.error("Error: Could not read IDENTITY.md");
    process.exit(1);
  }

  if (!identity) {
    process.exit(1);
  }

  // Read SOUL.md for vibe (personality description used as Agent Card description)
  let vibe: string | undefined;
  try {
    const soulPath = join(root, "SOUL.md");
    const soulFile = await parseWorkspaceFile<SoulFrontmatter>(soulPath);
    vibe = soulFile.frontmatter.vibe;
  } catch {
    // SOUL.md is optional for card export
  }

  const card: AgentCard = {
    name: identity.name,
    description: vibe || undefined,
    capabilities: {
      streaming: false,
      pushNotifications: false,
    },
    skills: (identity.capabilities || []).map((cap) => ({
      id: cap,
      name: cap.charAt(0).toUpperCase() + cap.slice(1).replace(/-/g, " "),
    })),
    authentication: manifest.agent.did
      ? { schemes: [manifest.agent.did.split(":").slice(0, 2).join(":")] }
      : undefined,
  };

  if (options.format === "json" || !options.format) {
    console.log(JSON.stringify(card, null, 2));
  } else {
    console.error(`Unknown format: ${options.format}`);
    process.exit(1);
  }
}
