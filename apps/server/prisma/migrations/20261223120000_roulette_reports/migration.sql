-- CreateTable
CREATE TABLE "RouletteReport" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" TEXT NOT NULL,
    "reporterKey" TEXT NOT NULL,
    "reporterAddr" TEXT NOT NULL,
    "reportedKey" TEXT NOT NULL,
    "reportedAddr" TEXT NOT NULL,
    "lines" TEXT,

    CONSTRAINT "RouletteReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RouletteBan" (
    "key" TEXT NOT NULL,
    "until" TIMESTAMP(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RouletteBan_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE INDEX "RouletteReport_reportedKey_createdAt_idx" ON "RouletteReport"("reportedKey", "createdAt");

-- CreateIndex
CREATE INDEX "RouletteReport_reporterKey_idx" ON "RouletteReport"("reporterKey");

-- CreateIndex
CREATE INDEX "RouletteReport_createdAt_idx" ON "RouletteReport"("createdAt");

