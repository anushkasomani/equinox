
export const CONTRACTS = {
  // Core protocol
  PERP_ENGINE: '0x829F68Dd2465CF80a57d741fD17066De70c01171' as `0x${string}`,
  //PERP_ENGINE_ZK: '0xf4b9f013894C8292be89460d58694E1874A63422' as `0x${string}`,
  LIQUIDITY_POOL: '0x36ebab69C5C1147c80152CF8dD94893685aBd23d' as `0x${string}`,
  VAULT: '0x15885409CE547A8Ef748f9D8c52a71c81d12F438' as `0x${string}`,
  RECEIVER: '0x50c2BFad34A14c39b7d3911cedfb20a0a5509385' as `0x${string}`,

  // Oracles
  TSLA_ORACLE: '0xbdc476cAC3F227483dda00C9D249a1fa3c8a8b74' as `0x${string}`,
  AAPL_ORACLE: '0xb53fbbd057E5E630065CD6830D077523eC8A49Fe' as `0x${string}`,
  CHAINLINK_MANAGER: '0xc68259202788ef79AE551aEbDA964f3e793893d7' as `0x${string}`,
  MARKET_STATUS_ORACLE: '0xCd85d430b6deFB65B3C4681608E851D896F2B524' as `0x${string}`,

  // Tokens
  USDC: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238' as `0x${string}`,
  S_TSLA: '0x825F007410290C710A7B94E163B1aC722f9f4D9D' as `0x${string}`,
  S_APPL: '0xF42cB5BC82f6998B9c4E6E9605cdaf7bcd8Cff8A' as `0x${string}`,

  // Utils library
  UTILS: '0x9cD2d8F6bf7020da840b530e642aebfEB18D8d09' as `0x${string}`,
} as const;

// CCIP config for cross-chain minting from Sepolia
export const CCIP_CONFIG = {
  sepolia: {
    receiver: CONTRACTS.RECEIVER,
    chainSelector: 16015286601757825753n, // Ethereum Sepolia
    senderContract: '0x343d00b0c2fD67cA9dD1E34e2dA820F62f3f988F' as `0x${string}`, // VaultContractSender on Sepolia
    usdcAddress: CONTRACTS.USDC,
  },
} as const;
