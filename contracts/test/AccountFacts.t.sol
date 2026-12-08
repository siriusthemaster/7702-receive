// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Base} from "./Base.t.sol";
import {PrivateReceive7702} from "../src/PrivateReceive7702.sol";
import {IPostQuantumAccount, IERC165Facts} from "../src/facts/IPostQuantumAccount.sol";

/// Post-Quantum Account Facts (ERCs PR 2327) on the main-EOA 7702 delegate.
contract AccountFactsTest is Base {
    PrivateReceive7702 delegateImpl;
    uint256 mainPk = 0xA11CE;
    address main;

    function setUp() public {
        _baseSetUp();
        delegateImpl = new PrivateReceive7702(address(drainImpl), address(registry));
        main = vm.addr(mainPk);
        vm.signAndAttachDelegation(address(delegateImpl), mainPk);
    }

    function test_interfaceIdIsXorOfSixSelectors() public pure {
        bytes4 x = IPostQuantumAccount.pqScheme.selector ^ IPostQuantumAccount.pqKeyCommitment.selector
            ^ IPostQuantumAccount.pqKeyIndex.selector ^ IPostQuantumAccount.classicalAuthorities.selector
            ^ IPostQuantumAccount.classicalCosigners.selector ^ IPostQuantumAccount.upgradeAuthorities.selector;
        assertEq(x, type(IPostQuantumAccount).interfaceId);
        assertEq(x, bytes4(0xe8c2c2bc)); // same id erc8441-ts computes (PQ_ACCOUNT_INTERFACE_ID)
    }

    function test_supportsInterface() public view {
        IERC165Facts a = IERC165Facts(main);
        assertTrue(a.supportsInterface(type(IPostQuantumAccount).interfaceId));
        assertTrue(a.supportsInterface(0x01ffc9a7));
        assertFalse(a.supportsInterface(0xffffffff));
    }

    function test_statesHonestClassicalFacts() public view {
        IPostQuantumAccount a = IPostQuantumAccount(main);
        assertEq(bytes(a.pqScheme()).length, 0, "names no PQ scheme it does not verify");
        assertEq(a.pqKeyCommitment(), bytes32(0));
        assertEq(a.pqKeyIndex(), 0);
        address[] memory auth = a.classicalAuthorities();
        assertEq(auth.length, 1);
        assertEq(auth[0], main, "rule 5: a 7702 account lists itself");
        assertEq(a.classicalCosigners().length, 0);
        address[] memory up = a.upgradeAuthorities();
        assertEq(up.length, 1);
        assertEq(up[0], main, "only the EOA can re-delegate");
    }

    function test_codeIsDelegationDesignator() public view {
        // Tracker step 1 reads this, so the delegate cannot answer its way out of "classical".
        assertEq(main.code, abi.encodePacked(hex"ef0100", address(delegateImpl)));
    }
}
