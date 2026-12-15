-- CreateTable
CREATE TABLE "SessionAvDoNotDisturb" (
    "sessionId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SessionAvDoNotDisturb_pkey" PRIMARY KEY ("sessionId","tenantId")
);

-- CreateIndex
CREATE INDEX "SessionAvDoNotDisturb_tenantId_idx" ON "SessionAvDoNotDisturb"("tenantId");

-- AddForeignKey
ALTER TABLE "SessionAvDoNotDisturb" ADD CONSTRAINT "SessionAvDoNotDisturb_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "Session"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SessionAvDoNotDisturb" ADD CONSTRAINT "SessionAvDoNotDisturb_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

