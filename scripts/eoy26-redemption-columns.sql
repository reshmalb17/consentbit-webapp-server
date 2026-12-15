-- Run once against CONSENT_WEBAPP before (or right after) deploying consent-manager.
-- Skip any line that fails with "duplicate column name" (already added).
ALTER TABLE Eoy26Code ADD COLUMN redeemedAt TEXT;
ALTER TABLE Eoy26Code ADD COLUMN redeemedSubscriptionId TEXT;
ALTER TABLE Eoy26Code ADD COLUMN emailSentAt TEXT;
-- 10-day reminder (services/eoy26Reminder.js): ISO time it was sent, or "skipped:<reason>".
ALTER TABLE Eoy26Code ADD COLUMN reminderSentAt TEXT;
