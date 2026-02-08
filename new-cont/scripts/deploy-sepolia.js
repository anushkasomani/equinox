/**
 * Usage:
 *   npx hardhat run scripts/deploy-sepolia.js --network sepolia
 */

const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

// ================================================================
// SEPOLIA-SPECIFIC CONFIG
// ================================================================

const { router, donId, gasLimit } = network.config;

// Sepolia USDC (Circle's official testnet USDC)
const USDC_ADDRESS = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";

// Sepolia CCIP Router
const CCIP_ROUTER_ADDRESS = "0x0BF3dE8c5D3e8A2B34D2BEeB17ABfCeBaf363A59";

// Ethereum Sepolia chain selector (for CCIP)
const SEPOLIA_CHAIN_SELECTOR = 16015286601757825753n;

const usdcAbi = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address account) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
];

const provider = new ethers.JsonRpcProvider(
  process.env.ALCHEMY_RPC_URL || "https://sepolia.infura.io/v3/f1edc87fbdfb4481a679028ae7ec375a"
);
const usdcContract = new ethers.Contract(USDC_ADDRESS, usdcAbi, provider);

// Deployment configuration
const CONFIG = {
  // Chainlink Functions subscription ID — UPDATE THIS for Sepolia
  chainlinkSubscriptionId: Number(process.env.CHAINLINK_SUB_ID) || 6242,

  // Initial liquidity
  initialLiquidityUSDC: ethers.parseUnits("10", 6), // 10 USDC for testing

  // Oracle configuration
  oracleWindowSize: 10,

  // Fee configuration
  lpShare: 7000,     // 70%
  protocolShare: 3000, // 30%
};

const colors = {
  reset: "\x1b[0m",
  bright: "\x1b[1m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
};

// Helper function to execute transactions with retries
async function executeTransaction(txPromise, description, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      console.log(`Executing ${description}... (attempt ${i + 1}/${retries})`);
      const tx = await txPromise;
      console.log(`Transaction sent: ${tx.hash}`);
      const receipt = await tx.wait();
      console.log(`✅ ${description} completed (Gas used: ${receipt.gasUsed})`);
      await new Promise((r) => setTimeout(r, 2000));
      return receipt;
    } catch (error) {
      console.error(`❌ Attempt ${i + 1} failed for ${description}: ${error.message}`);
      if (error.message.includes("nonce")) {
        console.log("Nonce issue detected, waiting 5s...");
        await new Promise((r) => setTimeout(r, 5000));
      }
      if (i === retries - 1) throw error;
      console.log("Retrying in 3s...");
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

async function main() {
  console.log(`\n${colors.cyan}${"=".repeat(60)}${colors.reset}`);
  console.log(`${colors.bright}🚀 SEPOLIA Deployment — Synthetic Equity Protocol${colors.reset}`);
  console.log(`${colors.cyan}${"=".repeat(60)}${colors.reset}\n`);

  if (network.name !== "sepolia") {
    console.error("❌ This script is for Sepolia only. Use --network sepolia");
    process.exit(1);
  }

  console.log(`Chainlink Functions Router: ${router}`);
  console.log(`Chainlink Functions DonID:  ${donId}`);
  console.log(`USDC Address:              ${USDC_ADDRESS}`);
  console.log(`CCIP Router:               ${CCIP_ROUTER_ADDRESS}\n`);

  const deployer = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, ethers.provider);
  const lpProvider = new ethers.Wallet(
    process.env.LP_PROVIDER_PRIVATE_KEY || process.env.DEPLOYER_PRIVATE_KEY,
    ethers.provider
  );
  const feeReceiver = new ethers.Wallet(
    process.env.FEE_RECEIVER_PRIVATE_KEY || process.env.DEPLOYER_PRIVATE_KEY,
    ethers.provider
  );
  const executor = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, ethers.provider);

  console.log(`Network:      ${network.name} (chainId: ${network.config.chainId})`);
  console.log(`Deployer:     ${deployer.address}`);
  console.log(`LP Provider:  ${lpProvider.address}`);
  console.log(`Fee Receiver: ${feeReceiver.address}\n`);

  const balance = await ethers.provider.getBalance(deployer.address);
  console.log(`Deployer balance: ${ethers.formatEther(balance)} ETH\n`);

  if (balance < ethers.parseEther("0.01")) {
    console.error("❌ Insufficient ETH for deployment. Need at least 0.01 ETH on Sepolia.");
    process.exit(1);
  }

  const deployments = {};

  try {
    // ========================================
    // 1. Deploy Utils Library
    // ========================================
    console.log(`${colors.bright}1. Deploying Utils Library...${colors.reset}`);
    const Utils = await ethers.getContractFactory("Utils");
    const utils = await Utils.deploy();
    await utils.waitForDeployment();
    const utilsAddress = await utils.getAddress();
    console.log(`✅ Utils deployed at: ${utilsAddress}\n`);

    // ========================================
    // 2. Deploy Oracle Infrastructure
    // ========================================
    console.log(`${colors.bright}2. Deploying Oracle Infrastructure (Sepolia)...${colors.reset}`);

    // Deploy MarketStatusOracle
    const MarketStatusOracle = await ethers.getContractFactory("MarketStatusOracle");
    const marketStatusOracle = await MarketStatusOracle.deploy(router, donId);
    await marketStatusOracle.waitForDeployment();
    deployments.marketStatusOracle = await marketStatusOracle.getAddress();
    console.log(`✅ MarketStatusOracle deployed at: ${deployments.marketStatusOracle}`);

    // Deploy TSLAOracleManager
    const TSLAOracleManager = await ethers.getContractFactory("TSLAOracleManager");
    const tslaOracle = await TSLAOracleManager.deploy(
      CONFIG.oracleWindowSize,
      deployments.marketStatusOracle,
      router,
      donId
    );
    await tslaOracle.waitForDeployment();
    deployments.tslaOracle = await tslaOracle.getAddress();
    console.log(`✅ TSLAOracleManager deployed at: ${deployments.tslaOracle}`);

    // Deploy AAPLOracleManager
    const AAPLOracleManager = await ethers.getContractFactory("AAPLOracleManager");
    const aaplOracle = await AAPLOracleManager.deploy(CONFIG.oracleWindowSize, router, donId);
    await aaplOracle.waitForDeployment();
    deployments.aaplOracle = await aaplOracle.getAddress();
    console.log(`✅ AAPLOracleManager deployed at: ${deployments.aaplOracle}`);

    // Deploy ChainlinkManager
    const ChainlinkManager = await ethers.getContractFactory("ChainlinkManager", {
      libraries: {
        "lib/Utils.sol:Utils": utilsAddress,
      },
    });
    const chainlinkManager = await ChainlinkManager.deploy(
      deployments.tslaOracle,
      deployments.aaplOracle,
      deployments.marketStatusOracle
    );
    await chainlinkManager.waitForDeployment();
    deployments.chainlinkManager = await chainlinkManager.getAddress();
    console.log(`✅ ChainlinkManager deployed at: ${deployments.chainlinkManager}\n`);

    // ========================================
    // 3. Deploy Core Protocol Contracts
    // ========================================
    console.log(`${colors.bright}3. Deploying Core Protocol Contracts...${colors.reset}`);

    // Deploy LiquidityPool
    const LiquidityPool = await ethers.getContractFactory("LiquidityPool");
    const liquidityPool = await LiquidityPool.deploy(USDC_ADDRESS);
    await liquidityPool.waitForDeployment();
    deployments.liquidityPool = await liquidityPool.getAddress();
    console.log(`✅ LiquidityPool deployed at: ${deployments.liquidityPool}`);

    // Deploy Vault
    const Vault = await ethers.getContractFactory("Vault", {
      libraries: {
        "lib/Utils.sol:Utils": utilsAddress,
      },
    });
    const vault = await Vault.deploy(
      USDC_ADDRESS,
      deployer.address,
      deployments.chainlinkManager
    );
    await vault.waitForDeployment();
    deployments.vault = await vault.getAddress();
    console.log(`✅ Vault deployed at: ${deployments.vault}`);

    // Deploy ReceiverContract (CCIP receiver on Sepolia)
    const ReceiverContract = await ethers.getContractFactory("ReceiverContract");
    const receiverContract = await ReceiverContract.deploy(
      CCIP_ROUTER_ADDRESS,
      USDC_ADDRESS,
      deployments.vault,
      deployments.chainlinkManager
    );
    await receiverContract.waitForDeployment();
    deployments.receiverContract = await receiverContract.getAddress();
    console.log(`✅ ReceiverContract deployed at: ${deployments.receiverContract}`);

    // Deploy PerpEngine
    const PerpEngine = await ethers.getContractFactory("PerpEngine");
    const perpEngine = await PerpEngine.deploy(
      USDC_ADDRESS,
      deployments.liquidityPool,
      deployments.chainlinkManager,
      deployments.vault,
      feeReceiver.address,
      executor.address
    );
    await perpEngine.waitForDeployment();
    deployments.perpEngine = await perpEngine.getAddress();
    console.log(`✅ PerpEngine deployed at: ${deployments.perpEngine}`);

    // Deploy PerpEngineZk
    const PerpEngineZk = await ethers.getContractFactory("PerpEngineZk");
    const perpEngineZk = await PerpEngineZk.deploy(
      deployer.address, // verifier — update later
      deployments.perpEngine,
      USDC_ADDRESS
    );
    await perpEngineZk.waitForDeployment();
    deployments.perpEngineZk = await perpEngineZk.getAddress();
    console.log(`✅ PerpEngineZk deployed at: ${deployments.perpEngineZk}\n`);

    // ========================================
    // 4. Deploy Synthetic Assets
    // ========================================
    console.log(`${colors.bright}4. Deploying Synthetic Assets...${colors.reset}`);

    const STSLA = await ethers.getContractFactory("sTSLA");
    const sTSLA = await STSLA.deploy();
    await sTSLA.waitForDeployment();
    deployments.sTSLA = await sTSLA.getAddress();
    console.log(`✅ sTSLA deployed at: ${deployments.sTSLA}`);

    const SAPPL = await ethers.getContractFactory("sAPPL");
    const sAPPL = await SAPPL.deploy();
    await sAPPL.waitForDeployment();
    deployments.sAPPL = await sAPPL.getAddress();
    console.log(`✅ sAPPL deployed at: ${deployments.sAPPL}\n`);

    // ========================================
    // 5. Verify All Deployments
    // ========================================
    console.log(`${colors.bright}5. Verifying Contract Deployments...${colors.reset}`);

    const allContracts = {
      Utils: utilsAddress,
      MarketStatusOracle: deployments.marketStatusOracle,
      TSLAOracleManager: deployments.tslaOracle,
      AAPLOracleManager: deployments.aaplOracle,
      ChainlinkManager: deployments.chainlinkManager,
      LiquidityPool: deployments.liquidityPool,
      Vault: deployments.vault,
      ReceiverContract: deployments.receiverContract,
      PerpEngine: deployments.perpEngine,
      PerpEngineZk: deployments.perpEngineZk,
      sTSLA: deployments.sTSLA,
      sAPPL: deployments.sAPPL,
    };

    for (const [name, address] of Object.entries(allContracts)) {
      const code = await ethers.provider.getCode(address);
      if (code === "0x") {
        throw new Error(`${name} contract not deployed properly at ${address}`);
      }
      console.log(`✅ ${name}: ${address}`);
    }
    console.log(`${colors.green}✅ All contracts verified on-chain${colors.reset}\n`);

    // ========================================
    // 6. Configure Permissions and Links
    // ========================================
    console.log(`${colors.bright}6. Configuring Permissions...${colors.reset}`);

    // Set Vault in synthetic tokens
    console.log("Setting vault permissions for synthetic tokens...");
    await executeTransaction(sTSLA.setVault(deployments.vault), "sTSLA.setVault");
    await executeTransaction(sAPPL.setVault(deployments.vault), "sAPPL.setVault");
    console.log("✅ Synthetic tokens configured");

    // Configure LiquidityPool
    console.log("Configuring LiquidityPool...");
    const setPerpTx = await liquidityPool.setPerpMarket(deployments.perpEngine);
    await setPerpTx.wait();
    console.log("  setPerpMarket ✅");

    const setVaultTx = await liquidityPool.setVault(deployments.vault);
    await setVaultTx.wait();
    console.log("  setVault ✅");

    // Verify
    const perpMarketAfter = await liquidityPool.perpMarket();
    const vaultAfter = await liquidityPool.vault();
    if (perpMarketAfter === ethers.ZeroAddress) throw new Error("setPerpMarket failed");
    if (vaultAfter === ethers.ZeroAddress) throw new Error("setVault failed");
    console.log(`${colors.green}✅ LiquidityPool configured${colors.reset}`);

    // Configure Vault
    console.log("Configuring Vault...");
    let tx;
    tx = await vault.setFeeReceiver(feeReceiver.address);
    await tx.wait(1);
    console.log("  setFeeReceiver ✅");

    tx = await vault.setPerpEngine(deployments.perpEngine);
    await tx.wait(1);
    console.log("  setPerpEngine ✅");

    tx = await vault.startUpProtocol(deployments.sTSLA, deployments.sAPPL, deployments.perpEngine);
    await tx.wait(1);
    console.log("  startUpProtocol ✅");
    console.log(`${colors.green}✅ Vault configured${colors.reset}`);

    // Configure PerpEngine
    console.log("Configuring PerpEngine...");
    tx = await perpEngine.setVaultAddress(deployments.vault);
    await tx.wait();
    console.log("  setVaultAddress ✅");

    tx = await perpEngine.setPerpEngineZk(deployments.perpEngineZk);
    await tx.wait();
    console.log("  setPerpEngineZk ✅");
    console.log(`${colors.green}✅ PerpEngine configured${colors.reset}\n`);

    // ========================================
    // 7. Initialize Liquidity Pool
    // ========================================
    console.log(`${colors.bright}7. Initializing Liquidity Pool...${colors.reset}`);

    const lpBalance = await usdcContract.balanceOf(lpProvider.address);
    console.log(`LP Provider USDC balance: ${ethers.formatUnits(lpBalance, 6)} USDC`);
    console.log(`Amount to deposit: ${ethers.formatUnits(CONFIG.initialLiquidityUSDC, 6)} USDC`);

    if (lpBalance < CONFIG.initialLiquidityUSDC) {
      console.warn("⚠️  Insufficient USDC for LP deposit — skipping liquidity initialization.");
      console.warn("   You can deposit later by calling LiquidityPool.deposit()");
    } else {
      // Approve USDC
      const approvalTx = await usdcContract
        .connect(lpProvider)
        .approve(deployments.liquidityPool, ethers.parseUnits("10000000", 6));
      await approvalTx.wait();

      const allowance = await usdcContract.allowance(lpProvider.address, deployments.liquidityPool);
      console.log(`Verified allowance: ${ethers.formatUnits(allowance, 6)} USDC`);

      // Deposit
      await executeTransaction(
        liquidityPool.connect(lpProvider).deposit(CONFIG.initialLiquidityUSDC),
        "Initial liquidity deposit"
      );
      console.log(
        `✅ Deposited ${ethers.formatUnits(CONFIG.initialLiquidityUSDC, 6)} USDC\n`
      );
    }

    // ========================================
    // 8. Verify Final State
    // ========================================
    console.log(`${colors.bright}8. Verifying Final State...${colors.reset}`);

    const totalLiquidity = await liquidityPool.totalLiquidity();
    const availableLiquidity = await liquidityPool.availableLiquidity();
    console.log(`LiquidityPool - Total:     ${ethers.formatUnits(totalLiquidity, 6)} USDC`);
    console.log(`LiquidityPool - Available: ${ethers.formatUnits(availableLiquidity, 6)} USDC`);

    const vaultContract = await ethers.getContractAt("Vault", deployments.vault);
    const isStarted = await vaultContract.isStarted();
    console.log(`Vault - Started: ${isStarted}`);

    // ========================================
    // 9. Save Deployment Addresses
    // ========================================
    console.log(`\n${colors.bright}9. Saving Deployment Info...${colors.reset}`);

    const deploymentInfo = {
      network: "sepolia",
      chainId: 11155111,
      deployer: deployer.address,
      timestamp: new Date().toISOString(),
      contracts: {
        utils: utilsAddress,
        marketStatusOracle: deployments.marketStatusOracle,
        tslaOracle: deployments.tslaOracle,
        aaplOracle: deployments.aaplOracle,
        chainlinkManager: deployments.chainlinkManager,
        liquidityPool: deployments.liquidityPool,
        vault: deployments.vault,
        receiverContract: deployments.receiverContract,
        perpEngine: deployments.perpEngine,
        perpEngineZk: deployments.perpEngineZk,
        sTSLA: deployments.sTSLA,
        sAPPL: deployments.sAPPL,
      },
      configuration: {
        usdcAddress: USDC_ADDRESS,
        ccipRouter: CCIP_ROUTER_ADDRESS,
        chainlinkFunctionsRouter: router,
        chainlinkDonId: donId,
        initialLiquidityUSDC: CONFIG.initialLiquidityUSDC.toString(),
        oracleWindowSize: CONFIG.oracleWindowSize,
        feeReceiver: feeReceiver.address,
        lpProvider: lpProvider.address,
      },
    };

    const deploymentPath = path.join(
      __dirname,
      "../deployments/sepolia_deployment.json"
    );
    fs.mkdirSync(path.dirname(deploymentPath), { recursive: true });
    fs.writeFileSync(deploymentPath, JSON.stringify(deploymentInfo, null, 2));
    console.log(`${colors.green}✅ Saved to: ${deploymentPath}${colors.reset}`);

    // ========================================
    // 10. Summary
    // ========================================
    console.log(`\n${colors.cyan}${"=".repeat(60)}${colors.reset}`);
    console.log(`${colors.bright}🎉 SEPOLIA DEPLOYMENT SUCCESSFUL!${colors.reset}`);
    console.log(`${colors.cyan}${"=".repeat(60)}${colors.reset}\n`);

    console.log(`${colors.bright}Oracle Infrastructure:${colors.reset}`);
    console.log(`  MarketStatusOracle: ${deployments.marketStatusOracle}`);
    console.log(`  TSLAOracleManager:  ${deployments.tslaOracle}`);
    console.log(`  AAPLOracleManager:  ${deployments.aaplOracle}`);
    console.log(`  ChainlinkManager:   ${deployments.chainlinkManager}`);

    console.log(`\n${colors.bright}Core Protocol:${colors.reset}`);
    console.log(`  LiquidityPool:   ${deployments.liquidityPool}`);
    console.log(`  Vault:           ${deployments.vault}`);
    console.log(`  PerpEngine:      ${deployments.perpEngine}`);
    console.log(`  PerpEngineZk:    ${deployments.perpEngineZk}`);
    console.log(`  ReceiverContract: ${deployments.receiverContract}`);

    console.log(`\n${colors.bright}Synthetic Assets:${colors.reset}`);
    console.log(`  sTSLA: ${deployments.sTSLA}`);
    console.log(`  sAPPL: ${deployments.sAPPL}`);

    console.log(`\n${colors.yellow}⚠️  Next steps:${colors.reset}`);
    console.log(`  1. Create a Chainlink Functions subscription on Sepolia`);
    console.log(`  2. Add the oracle contracts as consumers`);
    console.log(`  3. Fund the subscription with LINK`);
    console.log(`  4. Call sendRequest() on each oracle with the subscription ID`);
    console.log(`  5. Update frontend contract addresses`);

    return deployments;
  } catch (error) {
    console.error(`\n${colors.red}❌ Deployment failed:${colors.reset}`, error);
    process.exit(1);
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
