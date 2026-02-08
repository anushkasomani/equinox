/**
 * configure-sepolia.js
 * 
 * Runs steps 6-10 of the deployment (permissions, LP init, verify, save).
 * Uses the already-deployed contract addresses from sepolia_deployment.json.
 *
 * Usage:
 *   npx hardhat run scripts/configure-sepolia.js --network sepolia
 */

const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

// ================================================================
// Load deployed addresses
// ================================================================
const deploymentPath = path.join(__dirname, "../deployments/sepolia_deployment.json");
const deployment = JSON.parse(fs.readFileSync(deploymentPath, "utf-8"));

const ADDRESSES = {
  Utils:              deployment.contracts.Utils,
  MarketStatusOracle: deployment.contracts.MarketStatusOracle,
  TSLAOracleManager:  deployment.contracts.TSLAOracleManager,
  AAPLOracleManager:  deployment.contracts.AAPLOracleManager,
  ChainlinkManager:   deployment.contracts.ChainlinkManager,
  LiquidityPool:      deployment.contracts.LiquidityPool,
  Vault:              deployment.contracts.Vault,
  ReceiverContract:   deployment.contracts.ReceiverContract,
  PerpEngine:         deployment.contracts.PerpEngine,
  PerpEngineZk:       deployment.contracts.PerpEngineZk,
  sTSLA:              deployment.contracts.sTSLA,
  sAPPL:              deployment.contracts.sAPPL,
};

const USDC_ADDRESS = deployment.externalContracts.USDC;
const CCIP_ROUTER_ADDRESS = deployment.externalContracts.CCIPRouter;

const { router, donId, gasLimit } = network.config;

const usdcAbi = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address account) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
];

const CONFIG = {
  initialLiquidityUSDC: ethers.parseUnits("10", 6), // 10 USDC
};

const colors = {
  reset: "\x1b[0m",
  bright: "\x1b[1m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
};

// Helper: execute tx with retries
async function executeTransaction(txPromise, description, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      console.log(`  Executing ${description}... (attempt ${i + 1}/${retries})`);
      const tx = await txPromise;
      console.log(`  Tx sent: ${tx.hash}`);
      const receipt = await tx.wait();
      console.log(`  ✅ ${description} (Gas: ${receipt.gasUsed})`);
      await new Promise((r) => setTimeout(r, 2000)); // breathing room between txs
      return receipt;
    } catch (error) {
      console.error(`  ❌ Attempt ${i + 1} failed: ${error.message}`);
      if (error.message.includes("nonce")) {
        console.log("  Nonce issue, waiting 5s...");
        await new Promise((r) => setTimeout(r, 5000));
      }
      if (i === retries - 1) throw error;
      console.log("  Retrying in 3s...");
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

async function main() {
  console.log(`\n${colors.cyan}${"=".repeat(60)}${colors.reset}`);
  console.log(`${colors.bright}🔧 SEPOLIA Configuration — Steps 6-10${colors.reset}`);
  console.log(`${colors.cyan}${"=".repeat(60)}${colors.reset}\n`);

  if (network.name !== "sepolia") {
    console.error("❌ This script is for Sepolia only. Use --network sepolia");
    process.exit(1);
  }

  // Print loaded addresses
  console.log(`${colors.bright}Loaded deployed addresses:${colors.reset}`);
  for (const [name, addr] of Object.entries(ADDRESSES)) {
    console.log(`  ${name}: ${addr}`);
  }
  console.log(`  USDC: ${USDC_ADDRESS}`);
  console.log();

  // Signers
  const deployer = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, ethers.provider);
  const lpProvider = new ethers.Wallet(
    process.env.LP_PROVIDER_PRIVATE_KEY || process.env.DEPLOYER_PRIVATE_KEY,
    ethers.provider
  );
  const feeReceiver = new ethers.Wallet(
    process.env.FEE_RECEIVER_PRIVATE_KEY || process.env.DEPLOYER_PRIVATE_KEY,
    ethers.provider
  );

  console.log(`Deployer:     ${deployer.address}`);
  console.log(`LP Provider:  ${lpProvider.address}`);
  console.log(`Fee Receiver: ${feeReceiver.address}\n`);

  const balance = await ethers.provider.getBalance(deployer.address);
  console.log(`Deployer ETH balance: ${ethers.formatEther(balance)} ETH\n`);

  // Attach to already-deployed contracts
  const sTSLA         = await ethers.getContractAt("sTSLA", ADDRESSES.sTSLA, deployer);
  const sAPPL         = await ethers.getContractAt("sAPPL", ADDRESSES.sAPPL, deployer);
  const liquidityPool = await ethers.getContractAt("LiquidityPool", ADDRESSES.LiquidityPool, deployer);
  const vault         = await ethers.getContractAt("Vault", ADDRESSES.Vault, deployer);
  const perpEngine    = await ethers.getContractAt("PerpEngine", ADDRESSES.PerpEngine, deployer);
  const usdcContract  = new ethers.Contract(USDC_ADDRESS, usdcAbi, ethers.provider);

  try {
    // ========================================
    // 6. Configure Permissions and Links
    // ========================================
    console.log(`${colors.bright}6. Configuring Permissions...${colors.reset}`);

    // 6a. Synthetic tokens → set Vault
    console.log("Setting vault for synthetic tokens...");
    await executeTransaction(sTSLA.setVault(ADDRESSES.Vault), "sTSLA.setVault");
    await executeTransaction(sAPPL.setVault(ADDRESSES.Vault), "sAPPL.setVault");
    console.log(`${colors.green}✅ Synthetic tokens configured${colors.reset}\n`);

    // 6b. LiquidityPool → setPerpMarket + setVault
    console.log("Configuring LiquidityPool...");
    await executeTransaction(liquidityPool.setPerpMarket(ADDRESSES.PerpEngine), "LiquidityPool.setPerpMarket");
    await executeTransaction(liquidityPool.setVault(ADDRESSES.Vault), "LiquidityPool.setVault");

    // Verify
    const perpMarketAfter = await liquidityPool.perpMarket();
    const vaultAfter = await liquidityPool.vault();
    if (perpMarketAfter === ethers.ZeroAddress) throw new Error("setPerpMarket failed — still zero");
    if (vaultAfter === ethers.ZeroAddress) throw new Error("setVault failed — still zero");
    console.log(`${colors.green}✅ LiquidityPool configured${colors.reset}\n`);

    // 6c. Vault → setFeeReceiver, setPerpEngine, startUpProtocol
    console.log("Configuring Vault...");
    await executeTransaction(vault.setFeeReceiver(feeReceiver.address), "Vault.setFeeReceiver");
    await executeTransaction(vault.setPerpEngine(ADDRESSES.PerpEngine), "Vault.setPerpEngine");
    await executeTransaction(
      vault.startUpProtocol(ADDRESSES.sTSLA, ADDRESSES.sAPPL, ADDRESSES.PerpEngine),
      "Vault.startUpProtocol"
    );
    console.log(`${colors.green}✅ Vault configured${colors.reset}\n`);

    // 6d. PerpEngine → setVaultAddress, setPerpEngineZk
    console.log("Configuring PerpEngine...");
    await executeTransaction(perpEngine.setVaultAddress(ADDRESSES.Vault), "PerpEngine.setVaultAddress");
    await executeTransaction(perpEngine.setPerpEngineZk(ADDRESSES.PerpEngineZk), "PerpEngine.setPerpEngineZk");
    console.log(`${colors.green}✅ PerpEngine configured${colors.reset}\n`);

    // ========================================
    // 7. Initialize Liquidity Pool
    // ========================================
    console.log(`${colors.bright}7. Initializing Liquidity Pool...${colors.reset}`);

    const lpBalance = await usdcContract.balanceOf(lpProvider.address);
    console.log(`LP Provider USDC balance: ${ethers.formatUnits(lpBalance, 6)} USDC`);
    console.log(`Amount to deposit:        ${ethers.formatUnits(CONFIG.initialLiquidityUSDC, 6)} USDC`);

    if (lpBalance < CONFIG.initialLiquidityUSDC) {
      console.warn(`${colors.yellow}⚠️  Insufficient USDC — skipping LP deposit.${colors.reset}`);
      console.warn("   You can deposit later by calling LiquidityPool.deposit()");
    } else {
      // Approve
      const lpUSDC = usdcContract.connect(lpProvider);
      await executeTransaction(
        lpUSDC.approve(ADDRESSES.LiquidityPool, ethers.parseUnits("10000000", 6)),
        "USDC approve for LiquidityPool"
      );

      const allowance = await usdcContract.allowance(lpProvider.address, ADDRESSES.LiquidityPool);
      console.log(`  Verified allowance: ${ethers.formatUnits(allowance, 6)} USDC`);

      // Deposit
      const lpPool = liquidityPool.connect(lpProvider);
      await executeTransaction(
        lpPool.deposit(CONFIG.initialLiquidityUSDC),
        "LiquidityPool.deposit(10 USDC)"
      );
      console.log(`${colors.green}✅ Deposited ${ethers.formatUnits(CONFIG.initialLiquidityUSDC, 6)} USDC${colors.reset}\n`);
    }

    // ========================================
    // 8. Verify Final State
    // ========================================
    console.log(`${colors.bright}8. Verifying Final State...${colors.reset}`);

    const totalLiquidity     = await liquidityPool.totalLiquidity();
    const availableLiquidity = await liquidityPool.availableLiquidity();
    console.log(`  LiquidityPool - Total:     ${ethers.formatUnits(totalLiquidity, 6)} USDC`);
    console.log(`  LiquidityPool - Available: ${ethers.formatUnits(availableLiquidity, 6)} USDC`);

    const isStarted = await vault.isStarted();
    console.log(`  Vault - Started: ${isStarted}`);

    const vaultOnPerp = await perpEngine.vaultAddress();
    console.log(`  PerpEngine.vaultAddress: ${vaultOnPerp}`);

    const zkOnPerp = await perpEngine.perpEngineZk();
    console.log(`  PerpEngine.perpEngineZk: ${zkOnPerp}`);

    console.log(`${colors.green}✅ Final state looks good${colors.reset}\n`);

    // ========================================
    // 9. Save Updated Deployment Info
    // ========================================
    console.log(`${colors.bright}9. Saving Updated Deployment Info...${colors.reset}`);

    const deploymentInfo = {
      network: "sepolia",
      chainId: 11155111,
      deployer: deployer.address,
      deployedAt: deployment.deployedAt,
      configuredAt: new Date().toISOString(),
      contracts: ADDRESSES,
      externalContracts: {
        USDC: USDC_ADDRESS,
        CCIPRouter: CCIP_ROUTER_ADDRESS,
      },
      configuration: {
        chainlinkFunctionsRouter: router,
        chainlinkDonId: donId,
        initialLiquidityUSDC: CONFIG.initialLiquidityUSDC.toString(),
        feeReceiver: feeReceiver.address,
        lpProvider: lpProvider.address,
        vaultStarted: isStarted,
      },
    };

    fs.writeFileSync(deploymentPath, JSON.stringify(deploymentInfo, null, 2));
    console.log(`${colors.green}✅ Saved to: ${deploymentPath}${colors.reset}\n`);

    // ========================================
    // 10. Summary
    // ========================================
    console.log(`${colors.cyan}${"=".repeat(60)}${colors.reset}`);
    console.log(`${colors.bright}🎉 CONFIGURATION COMPLETE!${colors.reset}`);
    console.log(`${colors.cyan}${"=".repeat(60)}${colors.reset}\n`);

    console.log(`${colors.bright}Permissions set:${colors.reset}`);
    console.log(`  sTSLA.vault         → ${ADDRESSES.Vault}`);
    console.log(`  sAPPL.vault         → ${ADDRESSES.Vault}`);
    console.log(`  LiquidityPool.perp  → ${ADDRESSES.PerpEngine}`);
    console.log(`  LiquidityPool.vault → ${ADDRESSES.Vault}`);
    console.log(`  Vault.feeReceiver   → ${feeReceiver.address}`);
    console.log(`  Vault.perpEngine    → ${ADDRESSES.PerpEngine}`);
    console.log(`  Vault.startUpProtocol ✅`);
    console.log(`  PerpEngine.vault    → ${ADDRESSES.Vault}`);
    console.log(`  PerpEngine.zk       → ${ADDRESSES.PerpEngineZk}`);

    console.log(`\n${colors.bright}Liquidity Pool:${colors.reset}`);
    console.log(`  Total:     ${ethers.formatUnits(totalLiquidity, 6)} USDC`);
    console.log(`  Available: ${ethers.formatUnits(availableLiquidity, 6)} USDC`);

    console.log(`\n${colors.yellow}⚠️  Next steps:${colors.reset}`);
    console.log(`  1. Create Chainlink Functions subscription on Sepolia`);
    console.log(`  2. Add oracle contracts as consumers`);
    console.log(`  3. Fund the subscription with LINK`);
    console.log(`  4. Call sendRequest() on each oracle`);
    console.log(`  5. Update frontend contract addresses if needed`);

  } catch (error) {
    console.error(`\n${colors.red}❌ Configuration failed:${colors.reset}`, error);
    process.exit(1);
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
