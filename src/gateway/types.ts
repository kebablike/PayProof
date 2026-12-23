export interface ServiceConfig {
  id: string;
  name: string;
  upstreamUrl: string;
  priceUsd: number;
  timeoutMs: number;
  sellerAddress?: string;
  requiredFields?: string[];
}
