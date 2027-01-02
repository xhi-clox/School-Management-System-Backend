ALTER TABLE "Sale"
ADD COLUMN "amountPaid" DECIMAL(65,30) NOT NULL DEFAULT 0;

UPDATE "Sale"
SET "amountPaid" = "totalAmount"
WHERE LOWER("paymentStatus") = 'paid';
