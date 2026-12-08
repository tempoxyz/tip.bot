import * as Chat from '#/chat.ts'
import * as Slack from '#/lib/slack.ts'

export async function processSlackReactionMessage(
  message: Message<processSlackReactionMessage.Body>,
) {
  await Chat.getChat().initialize()
  // wrangler.jsonc's consumer allows 3 retries, so the 4th delivery is the last.
  await Chat.processSlackReaction(message.body, { lastAttempt: message.attempts > 3 })
}

processSlackReactionMessage.queueName = 'tipbot-slack-reaction' as const

export namespace processSlackReactionMessage {
  export type Body = Slack.ReactionEvent
}
