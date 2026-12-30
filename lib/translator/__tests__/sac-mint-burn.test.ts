/**
 * Test suite for the SAC Mint/Burn translation blueprint.
 *
 * XDR fixture encoding notes
 * ──────────────────────────
 * topics[0]    — SCV_SYMBOL (type 0x0f), length 4, "mint" or "burn".
 * topics[1..2] — SCV_ADDRESS (type 0x12) holding an ed25519 account key.
 * data         — NOT an XDR ScVal. decodeAmount() reads the first 8 bytes of
 *                the payload as the stroop value, so these fixtures use that
 *                8-byte form rather than the SCV_I128 the network emits.
 */

import { describe, it, expect } from "vitest";
import { StrKey } from "stellar-sdk";
import { translateEvent } from "../registry";
import { createSacMintBurnBlueprint } from "../blueprints/sac-mint-burn";
import type { RawEvent } from "../types";

const USDC_CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const XLM_CONTRACT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

const MINT_TOPIC = "0x0000000f000000046d696e74";
const BURN_TOPIC = "0x0000000f000000046275726e";

// 32-byte ed25519 public keys
const ADMIN_KEY = "46b154e5ed3790ed2ff68484460559e6502361ff3ac0d0197e98edf3700731d4";
const RECIPIENT_KEY = "c16847681b580e9fe1ee7d4c99496f6aa20bd5bf02712ccc338813bdb21559b9";
const HOLDER_KEY = "5c0e8833db222000465cc32bdf60ed355e6408d12e65e7c988bd25fa4aee6ddd";

/** Encodes a public key as an SCV_ADDRESS (account) ScVal. */
function addressTopic(key: string): string {
  return `0x000000120000000000000000${key}`;
}

/** The shortened G... form of a public key, as it appears in descriptions. */
function shortAddress(key: string): string {
  const address = StrKey.encodeEd25519PublicKey(Buffer.from(key, "hex"));
  return `${address.slice(0, 4)}...${address.slice(-4)}`;
}

const MINT_EVENT: RawEvent = {
  id: "0000200-0",
  contractId: USDC_CONTRACT,
  topics: [MINT_TOPIC, addressTopic(ADMIN_KEY), addressTopic(RECIPIENT_KEY)],
  data: "0x000000009502F900", // 2_500_000_000 stroops = 250.00
  ledger: 52_341_004,
  timestamp: 1_717_000_000,
  txHash: "d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5",
};

const BURN_EVENT: RawEvent = {
  id: "0000200-1",
  contractId: XLM_CONTRACT,
  topics: [BURN_TOPIC, addressTopic(HOLDER_KEY)],
  data: "0x000000000EE6B280", // 250_000_000 stroops = 25.00
  ledger: 52_341_006,
  timestamp: 1_717_000_030,
  txHash: "f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1",
};

describe("SAC Mint/Burn blueprint — mint", () => {
  it("translates a mint event to plain English", () => {
    const result = translateEvent(MINT_EVENT);

    expect(result.status).toBe("translated");
    expect(result.eventType).toBe("Mint");
    expect(result.description).toBe(
      `Admin [${shortAddress(ADMIN_KEY)}] minted 250.00 USDC to [${shortAddress(RECIPIENT_KEY)}]`
    );
  });
});

describe("SAC Mint/Burn blueprint — burn", () => {
  it("translates a burn event to plain English", () => {
    const result = translateEvent(BURN_EVENT);

    expect(result.status).toBe("translated");
    expect(result.eventType).toBe("Burn");
    expect(result.description).toBe(
      `Public Key [${shortAddress(HOLDER_KEY)}] burned 25.00 XLM`
    );
  });
});

describe("createSacMintBurnBlueprint", () => {
  it("names the blueprint after the contract's asset", () => {
    const blueprint = createSacMintBurnBlueprint(USDC_CONTRACT);

    expect(blueprint.contractId).toBe(USDC_CONTRACT);
    expect(blueprint.contractName).toBe("Stellar Asset Contract — Mint/Burn (USDC)");
  });

  it("returns null for an event that is neither mint nor burn", () => {
    const blueprint = createSacMintBurnBlueprint(USDC_CONTRACT);
    const transferEvent: RawEvent = {
      ...MINT_EVENT,
      topics: [
        "0x0000000f000000087472616e73666572", // "transfer"
        addressTopic(ADMIN_KEY),
        addressTopic(RECIPIENT_KEY),
      ],
    };

    expect(blueprint.translate(transferEvent, "en")).toBeNull();
  });
});
