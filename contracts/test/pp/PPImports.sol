// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;
// Pull the real Privacy Pools contracts (branch feat/stealth-withdrawals, commit e93fc5a) into the build.
import {Entrypoint} from "contracts/Entrypoint.sol";
import {PrivacyPoolSimple} from "contracts/implementations/PrivacyPoolSimple.sol";
import {PrivacyPoolComplex} from "contracts/implementations/PrivacyPoolComplex.sol";
import {ERC1967Proxy} from "@oz/proxy/ERC1967/ERC1967Proxy.sol";
