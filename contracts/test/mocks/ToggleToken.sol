// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title ToggleToken
/// @notice D-114 failure-injection ERC-20 for local tests. No permit function, so a PermitItem permit call
/// on it always reverts (and is caught), and authorization comes from a plain allowance.
/// Modes:
///   0 normal ERC-20 (returns true)
///   1 transfer and transferFrom return false and move nothing
///   2 transfer and transferFrom revert
///   3 USDT style: moves the value and returns no data
///   4 transfer from `blocked` reverts, every other transfer is normal (fails only the last step of a batch)
/// @author Sirius (@siriusthemaster)
contract ToggleToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint8 public mode;
    address public blocked;

    function setMode(uint8 m, address b) external {
        mode = m;
        blocked = b;
    }

    function mint(address to, uint256 v) external {
        balanceOf[to] += v;
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        return true;
    }

    function transfer(address to, uint256 v) external returns (bool) {
        uint8 m = mode;
        if (m == 1) return false;
        if (m == 2) revert("ToggleToken: off");
        if (m == 4 && msg.sender == blocked) revert("ToggleToken: blocked");
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        if (m == 3) {
            assembly {
                return(0, 0)
            }
        }
        return true;
    }

    function transferFrom(address f, address to, uint256 v) external returns (bool) {
        uint8 m = mode;
        if (m == 1) return false;
        if (m == 2) revert("ToggleToken: off");
        uint256 a = allowance[f][msg.sender];
        if (a != type(uint256).max) allowance[f][msg.sender] = a - v;
        balanceOf[f] -= v;
        balanceOf[to] += v;
        if (m == 3) {
            assembly {
                return(0, 0)
            }
        }
        return true;
    }
}
