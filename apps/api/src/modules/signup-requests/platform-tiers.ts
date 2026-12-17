/**
 * The packages a provider can sign up for on the platform page, with what each allows: the package plus the gift
 * (10% on the smaller ones, 5% on the large ones). Keep in step with src/lib/platform-tiers.ts in radius-portal-web.
 */
export interface PlatformTier { subscribers: number; servers: number; cardsPerMonth: number; /** Monthly price in SDG. */ price: number }

/** The limits a tier sets on a provider. */
export const tierLimits = (t: PlatformTier) => ({ subscribers: t.subscribers, servers: t.servers, cardsPerMonth: t.cardsPerMonth });

export const PLATFORM_TIERS: Record<string, PlatformTier> = {
  P100: { subscribers: 110, servers: 1, cardsPerMonth: 5500, price: 50000 },
  P150: { subscribers: 165, servers: 2, cardsPerMonth: 6600, price: 80000 },
  P200: { subscribers: 220, servers: 3, cardsPerMonth: 13200, price: 110000 },
  P250: { subscribers: 275, servers: 5, cardsPerMonth: 16500, price: 140000 },
  P350: { subscribers: 385, servers: 6, cardsPerMonth: 17600, price: 175000 },
  P400: { subscribers: 440, servers: 7, cardsPerMonth: 23100, price: 200000 },
  P450: { subscribers: 495, servers: 10, cardsPerMonth: 33000, price: 270000 },
  BUSINESS: { subscribers: 2100, servers: 20, cardsPerMonth: 84000, price: 475000 },
  BUSINESS_PLUS: { subscribers: 3150, servers: 25, cardsPerMonth: 84000, price: 680000 },
  DISTRIBUTORS: { subscribers: 3675, servers: 30, cardsPerMonth: 105000, price: 1300000 },
  VIB: { subscribers: 5250, servers: 100, cardsPerMonth: 136500, price: 3500000 },
};
