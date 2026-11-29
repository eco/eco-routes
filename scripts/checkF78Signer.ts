import { Wallet } from "ethers";

const EXPECTED_DEPLOYER = "0xf78f0f828ed32f6dd135af03fba362a290b6f860";

function checkSigner(): 0 | 1 {
  const key = process.env.PRIVATE_KEY?.trim();
  if (key === undefined || key === "") {
    console.error("PRIVATE_KEY is missing; signer identity is unverified.");
    return 1;
  }

  if (!/^(?:0x)?[0-9a-fA-F]{64}$/.test(key)) {
    console.error("PRIVATE_KEY is not a 32-byte hexadecimal key.");
    return 1;
  }

  const normalizedKey = key.startsWith("0x") ? key : `0x${key}`;
  let derivedAddress: string;
  try {
    derivedAddress = new Wallet(normalizedKey).address;
  } catch {
    console.error("Could not derive a public address from PRIVATE_KEY.");
    return 1;
  }

  console.log(`Derived public address: ${derivedAddress}`);
  if (derivedAddress.toLowerCase() !== EXPECTED_DEPLOYER) {
    console.error("Signer is not F78. No transaction was signed or submitted.");
    return 1;
  }

  console.log("Verified F78 signer. No transaction was signed or submitted.");
  return 0;
}

process.exitCode = checkSigner();
