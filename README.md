# AgentPay

A stablecoin payment rail for AI agents: a paywalled API (HTTP 402), an on-chain
Checkout contract, and a spending-limited wallet that an agent controls but
cannot abuse. Built with Solidity + Foundry, TypeScript (Node.js), and React,
running on Base Sepolia with real testnet USDC.

**Status:** work in progress.

## Deployed contracts (Base Sepolia)

TBD after deployment.

## Setup

TBD.

## Run the local market

TBD (a single command).

## Environment variables

See `.env.example`. Copy it to `.env` and fill in your own values. Never commit `.env`.

## Project structure

- `contracts/` Solidity contracts
- `test/` Foundry tests
- `script/` deploy scripts
- `server/` merchant server (HTTP 402)
- `agent/` the paying agent
- `frontend/` React storefront

## Design and write-up

See `design.md` and `WRITEUP.md`.