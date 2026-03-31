import { Connection, PublicKey } from "@solana/web3.js";
import fetch from "node-fetch";

const RPC_HTTP = process.env.RPC_HTTP || "https://api.mainnet-beta.solana.com";
const connection = new Connection(RPC_HTTP, "confirmed");

// Metaplex metadata program ID
const METADATA_PROGRAM_ID = new PublicKey(
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
);

/**
 * Derive Metaplex metadata PDA for a given mint
 */
function getMetadataPDA(mint) {
  const [pda] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("metadata"),
      METADATA_PROGRAM_ID.toBuffer(),
      new PublicKey(mint).toBuffer(),
    ],
    METADATA_PROGRAM_ID
  );
  return pda;
}

/**
 * Parse a raw metadata account buffer (Metaplex v1 layout)
 * Returns { name, symbol } or null
 */
function parseMetadataBuffer(data) {
  try {
    // Skip 1 (key) + 32 (updateAuthority) + 32 (mint) = 65 bytes
    let offset = 1 + 32 + 32;

    const nameLen = data.readUInt32LE(offset);
    offset += 4;
    const name = data
      .slice(offset, offset + nameLen)
      .toString("utf8")
      .replace(/\0/g, "")
      .trim();
    offset += nameLen;

    const symbolLen = data.readUInt32LE(offset);
    offset += 4;
    const symbol = data
      .slice(offset, offset + symbolLen)
      .toString("utf8")
      .replace(/\0/g, "")
      .trim();

    return { name, symbol };
  } catch {
    return null;
  }
}

/**
 * Get token price in USD via Jupiter Price API v2
 */
async function getTokenPriceUSD(mintAddress) {
  try {
    const url = `https://api.jup.ag/price/v2?ids=${mintAddress}`;
    const res = await fetch(url, { timeout: 5000 });
    const json = await res.json();
    const price = json?.data?.[mintAddress]?.price;
    return price ? parseFloat(price) : null;
  } catch {
    return null;
  }
}

/**
 * Main decoder — given a mint address, returns full token info
 */
export async function decodeToken(mintAddress) {
  try {
    const mint = new PublicKey(mintAddress);

    // 1. Fetch mint account (for supply + decimals)
    const mintInfo = await connection.getParsedAccountInfo(mint);
    const parsed = mintInfo?.value?.data?.parsed?.info;
    if (!parsed) return null;

    const decimals = parsed.decimals ?? 6;
    const rawSupply = BigInt(parsed.supply ?? "0");
    const supply = Number(rawSupply) / Math.pow(10, decimals);

    // 2. Fetch Metaplex metadata
    const metadataPDA = getMetadataPDA(mintAddress);
    const metaAccount = await connection.getAccountInfo(metadataPDA);
    const meta = metaAccount ? parseMetadataBuffer(metaAccount.data) : null;

    // 3. Fetch price from Jupiter
    const priceUSD = await getTokenPriceUSD(mintAddress);

    // 4. Compute MCAP
    const mcap =
      priceUSD !== null ? (supply * priceUSD).toFixed(2) : null;

    return {
      mint: mintAddress,
      name: meta?.name || "Unknown",
      symbol: meta?.symbol || "???",
      supply: supply.toFixed(0),
      priceUSD: priceUSD !== null ? priceUSD.toFixed(8) : null,
      mcapUSD: mcap,
      time: new Date().toISOString(),
    };
  } catch (err) {
    console.error("[decoder] Error:", err.message);
    return null;
  }
}

