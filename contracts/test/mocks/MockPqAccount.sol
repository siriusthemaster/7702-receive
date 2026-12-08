// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IPostQuantumAccount, IERC165Facts} from "../../src/facts/IPostQuantumAccount.sol";

/// Configurable Account Facts answers, to exercise every tracker step in the erc8441-ts reader.
contract MockPqAccount is IPostQuantumAccount, IERC165Facts {
    string internal scheme;
    address[] internal auth;
    address[] internal cosign;
    address[] internal up;

    constructor(string memory s, address[] memory a, address[] memory c, address[] memory u) {
        scheme = s;
        auth = a;
        cosign = c;
        up = u;
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == type(IPostQuantumAccount).interfaceId || id == 0x01ffc9a7;
    }

    function pqScheme() external view returns (string memory) { return scheme; }
    function pqKeyCommitment() external pure returns (bytes32) { return keccak256("wots-key-0"); }
    function pqKeyIndex() external pure returns (uint256) { return 0; }
    function classicalAuthorities() external view returns (address[] memory) { return auth; }
    function classicalCosigners() external view returns (address[] memory) { return cosign; }
    function upgradeAuthorities() external view returns (address[] memory) { return up; }
}
