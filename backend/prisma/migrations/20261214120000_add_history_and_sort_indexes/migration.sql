-- CreateIndex
CREATE INDEX "MarketSummary_timestamp_idx" ON "MarketSummary"("timestamp");

-- CreateIndex
CREATE INDEX "Stock_percentageChange_idx" ON "Stock"("percentageChange");

-- CreateIndex
CREATE INDEX "Stock_lastTradedPrice_idx" ON "Stock"("lastTradedPrice");

-- CreateIndex
CREATE INDEX "Stock_turnover_idx" ON "Stock"("turnover");

-- CreateIndex
CREATE INDEX "Stock_volume_idx" ON "Stock"("volume");

-- CreateIndex
CREATE INDEX "Stock_totalTrades_idx" ON "Stock"("totalTrades");