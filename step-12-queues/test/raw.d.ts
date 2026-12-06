declare module "*.sql?raw" {
  const content: string;
  export default content;
}

declare module "cloudflare:test" {
  export function runDurableObjectAlarm(stub: unknown): Promise<boolean>;
}
