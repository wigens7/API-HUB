// Run this on YOUR OWN computer, never on a server:  node scripts/tron-keygen.js
// It creates a new 12-word recovery phrase and prints the matching public key (xpub).
// Put ONLY the xpub in Railway as TRON_XPUB. Keep the 12 words offline: they control every deposit address.
(async () => {
  const { generateMnemonic, mnemonicToSeedSync } = await import('@scure/bip39');
  const { wordlist } = await import('@scure/bip39/wordlists/english.js');
  const { HDKey } = await import('@scure/bip32');
  const words = process.argv[2] ? process.argv.slice(2).join(' ') : generateMnemonic(wordlist, 128);
  const account = HDKey.fromMasterSeed(mnemonicToSeedSync(words)).derive("m/44'/195'/0'");
  if (!process.argv[2]) console.log('RECOVERY PHRASE (write it down, keep it offline, never share it):\n' + words + '\n');
  console.log('TRON_XPUB (safe to put in Railway):\n' + account.publicExtendedKey);
})();
