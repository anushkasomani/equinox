/**
 * verify-sepolia.js
 *
 * Verifies and publishes all deployed contracts on Etherscan.
 * Reads addresses from sepolia_deployment.json.
 *
 * Usage:
 *   npx hardhat run scripts/verify-sepolia.js --network sepolia
 *
 * NOTE: You need ETHERSCAN_API_KEY set in your .env file.
 *       Get one free at https://etherscan.io/apis
 */

const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

// ================================================================
// Load deployment
// ================================================================
const deploymentPath = path.join(__dirname, "../deployments/sepolia_deployment.json");
const deployment = JSON.parse(fs.readFileSync(deploymentPath, "utf-8"));
const C = deployment.contracts;
const EXT = deployment.externalContracts;
const CFG = deployment.configuration;

const DEPLOYER = deployment.deployer; // 0x072Ecc90fA0Ac2292e760a57304A87Ad6c32bc89

const colors = {
  reset: "\x1b[0m",
  bright: "\x1b[1m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
};

// ================================================================
// Each contract with its constructor args
// ================================================================
function getVerificationTasks() {
  return [
    // 1. Utils — no constructor args, it's a library
    {
      name: "Utils",
      address: C.Utils,
      constructorArguments: [],
    },

    // 2. MarketStatusOracle(router, donId)
    {
      name: "MarketStatusOracle",
      address: C.MarketStatusOracle,
      constructorArguments: [
        CFG.chainlinkFunctionsRouter,
        CFG.chainlinkDonId,
      ],
    },

    // 3. TSLAOracleManager(windowSize, marketStatusOracle, router, donId)
    {
      name: "TSLAOracleManager",
      address: C.TSLAOracleManager,
      constructorArguments: [
        10, // oracleWindowSize
        C.MarketStatusOracle,
        CFG.chainlinkFunctionsRouter,
        CFG.chainlinkDonId,
      ],
    },

    // 4. AAPLOracleManager(windowSize, router, donId)
    {
      name: "AAPLOracleManager",
      address: C.AAPLOracleManager,
      constructorArguments: [
        10, // oracleWindowSize
        CFG.chainlinkFunctionsRouter,
        CFG.chainlinkDonId,
      ],
    },

    // 5. ChainlinkManager(tslaOracle, aaplOracle, marketStatusOracle)
    //    NOTE: This contract links Utils library
    {
      name: "ChainlinkManager",
      address: C.ChainlinkManager,
      constructorArguments: [
        C.TSLAOracleManager,
        C.AAPLOracleManager,
        C.MarketStatusOracle,
      ],
      libraries: {
        "lib/Utils.sol:Utils": C.Utils,
      },
    },

    // 6. LiquidityPool(usdc)
    {
      name: "LiquidityPool",
      address: C.LiquidityPool,
      constructorArguments: [EXT.USDC],
    },

    // 7. Vault(usdc, deployer, chainlinkManager)
    //    NOTE: Links Utils library
    {
      name: "Vault",
      address: C.Vault,
      constructorArguments: [
        EXT.USDC,
        DEPLOYER,
        C.ChainlinkManager,
      ],
      libraries: {
        "lib/Utils.sol:Utils": C.Utils,
      },
    },

    // 8. ReceiverContract(ccipRouter, usdc, vault, chainlinkManager)
    {
      name: "ReceiverContract",
      address: C.ReceiverContract,
      constructorArguments: [
        EXT.CCIPRouter,
        EXT.USDC,
        C.Vault,
        C.ChainlinkManager,
      ],
    },

    // 9. PerpEngine(usdc, liquidityPool, chainlinkManager, vault, feeReceiver, executor)
    {
      name: "PerpEngine",
      address: C.PerpEngine,
      constructorArguments: [
        EXT.USDC,
        C.LiquidityPool,
        C.ChainlinkManager,
        C.Vault,
        DEPLOYER, // feeReceiver = deployer
        DEPLOYER, // executor = deployer
      ],
    },

    // 10. PerpEngineZk(verifier=deployer, perpEngine, usdc)
    {
      name: "PerpEngineZk",
      address: C.PerpEngineZk,
      constructorArguments: [
        DEPLOYER, // verifier placeholder
        C.PerpEngine,
        EXT.USDC,
      ],
    },

    // 11. sTSLA — no constructor args
    {
      name: "sTSLA",
      address: C.sTSLA,
      constructorArguments: [],
      contract: "contracts/sTSLA.sol:sTSLA",
    },

    // 12. sAPPL — no constructor args
    {
      name: "sAPPL",
      address: C.sAPPL,
      constructorArguments: [],
      contract: "contracts/sAPPL.sol:sAPPL",
    },
  ];
}

async function main() {
  console.log(`\n${colors.cyan}${"=".repeat(60)}${colors.reset}`);
  console.log(`${colors.bright}🔍 Etherscan Verification — All Sepolia Contracts${colors.reset}`);
  console.log(`${colors.cyan}${"=".repeat(60)}${colors.reset}\n`);

  if (!process.env.ETHERSCAN_API_KEY || process.env.ETHERSCAN_API_KEY === "YOUR_ETHERSCAN_API_KEY_HERE") {
    console.error(`${colors.red}❌ ETHERSCAN_API_KEY not set in .env${colors.reset}`);
    console.error("   Get a free key at: https://etherscan.io/apis");
    process.exit(1);
  }

  const tasks = getVerificationTasks();

  console.log(`Will verify ${tasks.length} contracts:\n`);
  for (const t of tasks) {
    console.log(`  ${t.name}: ${t.address}`);
  }
  console.log();

  const results = { success: [], failed: [], alreadyVerified: [] };

  for (const task of tasks) {
    console.log(`${colors.bright}▸ Verifying ${task.name} at ${task.address}...${colors.reset}`);

    try {
      const verifyArgs = {
        address: task.address,
        constructorArguments: task.constructorArguments,
      };

      // If the contract uses libraries or has ambiguous bytecode, specify fully qualified name
      if (task.contract) {
        verifyArgs.contract = task.contract;
      } else if (task.libraries) {
        const contractMap = {
          ChainlinkManager: "contracts/ChainlinkManager.sol:ChainlinkManager",
          Vault: "contracts/Vault.sol:Vault",
        };
        if (contractMap[task.name]) {
          verifyArgs.contract = contractMap[task.name];
        }
      }

      await hre.run("verify:verify", verifyArgs);
      console.log(`${colors.green}  ✅ ${task.name} verified!${colors.reset}\n`);
      results.success.push(task.name);
    } catch (error) {
      const msg = error.message || "";
      if (msg.includes("Already Verified") || msg.includes("already verified")) {
        console.log(`${colors.yellow}  ⏩ ${task.name} already verified${colors.reset}\n`);
        results.alreadyVerified.push(task.name);
      } else {
        console.error(`${colors.red}  ❌ ${task.name} failed: ${msg}${colors.reset}\n`);
        results.failed.push({ name: task.name, error: msg });
      }
    }

    // Rate-limit: Etherscan has a 5 req/sec limit on free tier
    await new Promise((r) => setTimeout(r, 3000));
  }

  // ========================================
  // Summary
  // ========================================
  console.log(`\n${colors.cyan}${"=".repeat(60)}${colors.reset}`);
  console.log(`${colors.bright}📋 Verification Summary${colors.reset}`);
  console.log(`${colors.cyan}${"=".repeat(60)}${colors.reset}\n`);

  if (results.success.length > 0) {
    console.log(`${colors.green}✅ Verified (${results.success.length}):${colors.reset}`);
    results.success.forEach((n) => console.log(`   ${n}`));
  }
  if (results.alreadyVerified.length > 0) {
    console.log(`${colors.yellow}⏩ Already verified (${results.alreadyVerified.length}):${colors.reset}`);
    results.alreadyVerified.forEach((n) => console.log(`   ${n}`));
  }
  if (results.failed.length > 0) {
    console.log(`${colors.red}❌ Failed (${results.failed.length}):${colors.reset}`);
    results.failed.forEach((f) => console.log(`   ${f.name}: ${f.error.substring(0, 120)}`));
  }

  console.log(`\n${colors.bright}Etherscan links:${colors.reset}`);
  for (const t of tasks) {
    console.log(`  ${t.name}: https://sepolia.etherscan.io/address/${t.address}#code`);
  }
  console.log();
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
