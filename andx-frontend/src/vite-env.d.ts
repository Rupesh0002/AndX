/// <reference types="vite/client" />
interface ImportMetaEnv { readonly VITE_API_URL?: string; readonly VITE_RPC_URL?: string; readonly VITE_VAULT_ADDRESS?: string; readonly VITE_CHAIN_ID?: string }
interface Window { ethereum?: import("viem").EIP1193Provider }
