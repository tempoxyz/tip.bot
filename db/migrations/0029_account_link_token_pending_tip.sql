-- Lets a connect link carry the tip that prompted it, which Tipbot sends once after the connect,
-- and the Slack message of the connect prompt, which Tipbot replaces with the Connected card.
ALTER TABLE "account_link_token" ADD COLUMN "pending_tip" TEXT;
ALTER TABLE "account_link_token" ADD COLUMN "prompt_message_id" TEXT;
ALTER TABLE "account_link_token" ADD COLUMN "prompt_thread_id" TEXT;
