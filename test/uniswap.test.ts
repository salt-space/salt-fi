import { decodeFunctionData, getAddress, type Hex, parseAbi, slice } from "viem";
import { describe, expect, it } from "vitest";
import { encodeExactInputSingle, encodeSwapToNative, ROUTER_ADDRESS_THIS, UNISWAP_V3_BY_CHAIN } from "../src/uniswap.js";

const ROUTER_ABI = parseAbi([
  "struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }",
  "function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)",
  "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
]);

// SwapRouter02's selectors, so an encoding can't silently pick another overload
// (unwrapWETH9(uint256), or the deadline / previous-blockhash multicalls).
const SELECTOR = {
  exactInputSingle: "0x04e45aaf",
  unwrapWETH9: "0x49404b7c",
  multicall: "0xac9650d8",
} as const;

const WETH = UNISWAP_V3_BY_CHAIN["42161"].weth;
const USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const ACCOUNT = getAddress("0x00000000000000000000000000000000000fa11e");

describe("encodeSwapToNative", () => {
  const data = encodeSwapToNative({
    tokenIn: USDC,
    wrappedNative: WETH,
    fee: 500,
    recipient: ACCOUNT,
    amountIn: 5_000_000n,
    amountOutMinimum: 2_200_000_000_000_000n,
  });
  const outer = decodeFunctionData({ abi: ROUTER_ABI, data });
  const calls = (outer.args?.[0] ?? []) as Hex[];

  it("is one multicall of two router calls", () => {
    expect(slice(data, 0, 4)).toBe(SELECTOR.multicall);
    expect(outer.functionName).toBe("multicall");
    expect(calls).toHaveLength(2);
  });

  it("first swaps into the wrapped native token, kept by the router", () => {
    expect(slice(calls[0], 0, 4)).toBe(SELECTOR.exactInputSingle);
    const swap = decodeFunctionData({ abi: ROUTER_ABI, data: calls[0] });
    expect(swap.args).toEqual([
      {
        tokenIn: USDC,
        tokenOut: WETH,
        fee: 500,
        recipient: ROUTER_ADDRESS_THIS,
        amountIn: 5_000_000n,
        amountOutMinimum: 2_200_000_000_000_000n,
        sqrtPriceLimitX96: 0n,
      },
    ]);
    expect(ROUTER_ADDRESS_THIS).toBe("0x0000000000000000000000000000000000000002");
  });

  it("then unwraps to the account, with the slippage floor as the unwrap minimum", () => {
    expect(slice(calls[1], 0, 4)).toBe(SELECTOR.unwrapWETH9);
    const unwrap = decodeFunctionData({ abi: ROUTER_ABI, data: calls[1] });
    expect(unwrap.functionName).toBe("unwrapWETH9");
    expect(unwrap.args).toEqual([2_200_000_000_000_000n, ACCOUNT]);
  });
});

describe("encodeExactInputSingle", () => {
  it("swaps ERC-20 → ERC-20 straight to the recipient, as before", () => {
    const data = encodeExactInputSingle({
      tokenIn: USDC,
      tokenOut: WETH,
      fee: 3000,
      recipient: ACCOUNT,
      amountIn: 1n,
      amountOutMinimum: 0n,
    });
    expect(slice(data, 0, 4)).toBe(SELECTOR.exactInputSingle);
    const swap = decodeFunctionData({ abi: ROUTER_ABI, data });
    expect(swap.args?.[0]).toMatchObject({ tokenOut: WETH, recipient: ACCOUNT });
  });
});
