-- A sold card can be replaced once by a new one.
ALTER TABLE "Voucher" ADD COLUMN "replacedById" UUID;
CREATE UNIQUE INDEX "Voucher_replacedById_key" ON "Voucher"("replacedById");

-- The platform's packages, until now a list in the code. The values are the ones the code had.
CREATE TABLE "PlatformTier" (
    "code" TEXT NOT NULL,
    "nameAr" TEXT NOT NULL,
    "nameEn" TEXT NOT NULL,
    "subscribers" INTEGER NOT NULL,
    "servers" INTEGER NOT NULL,
    "cards" INTEGER NOT NULL,
    "giftSubscribers" INTEGER NOT NULL DEFAULT 0,
    "giftCards" INTEGER NOT NULL DEFAULT 0,
    "price" DECIMAL(14,2) NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PlatformTier_pkey" PRIMARY KEY ("code")
);
INSERT INTO "PlatformTier" ("code", "nameAr", "nameEn", "subscribers", "servers", "cards", "price", "giftSubscribers", "giftCards", "updatedAt") VALUES
  ('P100', 'خطة 100 عميل', '100 subscribers plan', 100, 1, 5000, 50000, 10, 500, CURRENT_TIMESTAMP),
  ('P150', 'خطة 150 عميل', '150 subscribers plan', 150, 2, 6000, 80000, 15, 600, CURRENT_TIMESTAMP),
  ('P200', 'خطة 200 عميل', '200 subscribers plan', 200, 3, 12000, 110000, 20, 1200, CURRENT_TIMESTAMP),
  ('P250', 'خطة 250 عميل', '250 subscribers plan', 250, 5, 15000, 140000, 25, 1500, CURRENT_TIMESTAMP),
  ('P350', 'خطة 350 عميل', '350 subscribers plan', 350, 6, 16000, 175000, 35, 1600, CURRENT_TIMESTAMP),
  ('P400', 'خطة 400 عميل', '400 subscribers plan', 400, 7, 21000, 200000, 40, 2100, CURRENT_TIMESTAMP),
  ('P450', 'خطة 450 عميل', '450 subscribers plan', 450, 10, 30000, 270000, 45, 3000, CURRENT_TIMESTAMP),
  ('BUSINESS', 'باقة أعمال', 'Business package', 2000, 20, 80000, 475000, 100, 4000, CURRENT_TIMESTAMP),
  ('BUSINESS_PLUS', 'باقة الأعمال مميز', 'Business Plus package', 3000, 25, 80000, 680000, 150, 4000, CURRENT_TIMESTAMP),
  ('DISTRIBUTORS', 'باقة الموزعين', 'Distributors package', 3500, 30, 100000, 1300000, 175, 5000, CURRENT_TIMESTAMP),
  ('VIB', 'موزعين VIB', 'VIB distributors', 5000, 100, 130000, 3500000, 250, 6500, CURRENT_TIMESTAMP);
