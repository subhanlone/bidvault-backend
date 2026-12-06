-- Review of PRs #67/#68: PlatformSetting_values_check was one CHECK over ten columns, so a refused
-- update said only that "the settings" were wrong. One named CHECK per setting, the same rules: each
-- must be positive (sellerGraduationSales may be 0), as the admin settings form already requires.
ALTER TABLE "PlatformSetting" DROP CONSTRAINT "PlatformSetting_values_check";
ALTER TABLE "PlatformSetting" ADD CONSTRAINT "PlatformSetting_maxBidIncrement_check" CHECK ("maxBidIncrement" > 0);
ALTER TABLE "PlatformSetting" ADD CONSTRAINT "PlatformSetting_minListingPrice_check" CHECK ("minListingPrice" > 0);
ALTER TABLE "PlatformSetting" ADD CONSTRAINT "PlatformSetting_reviewTimeoutHours_check" CHECK ("reviewTimeoutHours" > 0);
ALTER TABLE "PlatformSetting" ADD CONSTRAINT "PlatformSetting_paymentDeadlineHours_check" CHECK ("paymentDeadlineHours" > 0);
ALTER TABLE "PlatformSetting" ADD CONSTRAINT "PlatformSetting_reviewEditWindowHours_check" CHECK ("reviewEditWindowHours" > 0);
ALTER TABLE "PlatformSetting" ADD CONSTRAINT "PlatformSetting_shipByHours_check" CHECK ("shipByHours" > 0);
ALTER TABLE "PlatformSetting" ADD CONSTRAINT "PlatformSetting_newSellerMonthlyItems_check" CHECK ("newSellerMonthlyItems" > 0);
ALTER TABLE "PlatformSetting" ADD CONSTRAINT "PlatformSetting_newSellerMonthlyValue_check" CHECK ("newSellerMonthlyValue" > 0);
ALTER TABLE "PlatformSetting" ADD CONSTRAINT "PlatformSetting_usdToPkrRate_check" CHECK ("usdToPkrRate" > 0);
ALTER TABLE "PlatformSetting" ADD CONSTRAINT "PlatformSetting_sellerGraduationSales_check" CHECK ("sellerGraduationSales" >= 0);
