import * as Chat from '#/chat.ts'
import * as Slack from '#/lib/slack.ts'
import * as Timing from '#/lib/timing.ts'

/**
 * Runs the delayed backup copy of a Slack reaction. The webhook processes the reaction right away
 * and marks it done, so this only does work when that run failed or the Worker stopped first.
 */
export async function processSlackReactionMessage(
  message: Message<processSlackReactionMessage.Body>,
) {
  await Chat.getChat().initialize()
  if (await Chat.getChat().getState().get(processSlackReactionMessage.doneKey(message.body))) return
  // Times start when the webhook enqueued the reaction, so `handler_ms` is the queue delay.
  const timing = Timing.create('queue', message.timestamp.getTime())
  await Timing.run(timing, async () => {
    Timing.mark('handler_ms')
    Timing.set('attempt', message.attempts)
    // wrangler.jsonc's consumer allows 3 retries, so the 4th delivery is the last.
    await Chat.processSlackReaction(message.body, { lastAttempt: message.attempts > 3 })
  }).finally(() => Timing.log(timing))
}

processSlackReactionMessage.queueName = 'tipbot-slack-reaction' as const
processSlackReactionMessage.doneKey = (reaction: Slack.ReactionEvent) =>
  `slack:reaction:done:${reaction.event_id ?? reaction.event_ts}`

export namespace processSlackReactionMessage {
  export type Body = Slack.ReactionEvent
}
