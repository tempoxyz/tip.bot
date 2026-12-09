import * as Chat from '#/chat.ts'
import * as Slack from '#/lib/slack.ts'
import * as Timing from '#/lib/timing.ts'

export async function processSlackReactionMessage(
  message: Message<processSlackReactionMessage.Body>,
) {
  // Times start when the webhook enqueued the reaction, so `handler_ms` is the queue delay.
  const timing = Timing.create('queue', message.timestamp.getTime())
  await Timing.run(timing, async () => {
    Timing.mark('handler_ms')
    Timing.set('attempt', message.attempts)
    // Time from Slack's reaction event until the webhook enqueued it.
    Timing.set(
      'enqueue_after_event_ms',
      message.timestamp.getTime() - Math.round(Number(message.body.event_ts) * 1000),
    )
    await Chat.getChat().initialize()
    // wrangler.jsonc's consumer allows 3 retries, so the 4th delivery is the last.
    await Chat.processSlackReaction(message.body, { lastAttempt: message.attempts > 3 })
  }).finally(() => Timing.log(timing))
}

processSlackReactionMessage.queueName = 'tipbot-slack-reaction' as const

export namespace processSlackReactionMessage {
  export type Body = Slack.ReactionEvent
}
