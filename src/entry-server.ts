import serverEntry from '@tanstack/react-start/server-entry'
import { DurableObject } from 'cloudflare:workers'
import { api } from '#/api.ts'
import * as Chat from '#/chat.ts'
import { sweepClaimableAccounts } from '#/crons/claim.ts'
import { closeExpired } from '#/crons/close.ts'
import { checkTipBatches } from '#/crons/tips.ts'
import { rpc } from '#/lib/rpc.ts'
import * as TempoId from '#/lib/tempoId.ts'
import { processPendingTipMessage } from '#/queues/pendingTip.ts'
import { processSlackReactionMessage } from '#/queues/slackReaction.ts'
import { z } from 'zod'

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    if (url.pathname === '/install/slack')
      return Response.redirect(
        new URL(rpc.api.chat.slack.install.$url().pathname, url).toString(),
        302,
      )
    if (url.pathname.startsWith('/api/')) return api.fetch(new Request(url, request), env, ctx)
    return serverEntry.fetch(request, { context: { ctx, env, request } })
  },
  async queue(batch, env) {
    const queueName = (() => {
      const previewApex = env.HOST.endsWith('.tip.bot') ? env.HOST.replace('.tip.bot', '') : ''
      if (previewApex) return batch.queue.replace(`-${previewApex}`, '')
      return batch.queue
    })()
    const queue = z.parse(
      z.enum([processPendingTipMessage.queueName, processSlackReactionMessage.queueName]),
      queueName,
    )
    const handler = {
      [processPendingTipMessage.queueName]: processPendingTipMessage,
      [processSlackReactionMessage.queueName]: processSlackReactionMessage,
    }[queue]
    for (const message of batch.messages) {
      try {
        await handler(message as never)
        message.ack()
      } catch (error) {
        if (message.attempts >= 3)
          console.error(`${queue} queue message reached DLQ threshold:`, message.id)
        console.error(`Queue message ${message.id} failed:`, error)
        message.retry(
          error instanceof Chat.RetrySlackReactionError ? { delaySeconds: 45 } : {}, // 45 seconds
        )
      }
    }
  },
  scheduled(controller, env, ctx) {
    // TODO: cron union type gen
    // https://github.com/cloudflare/workers-sdk/pull/12740
    const crons = {
      // Each task runs to the end even when the other fails.
      '* * * * *': (env: Env, ctx: ExecutionContext) =>
        Promise.allSettled([
          checkTipBatches(env, ctx),
          closeExpired(env, ctx),
          sweepClaimableAccounts(env, ctx),
        ]).then((results) => {
          for (const result of results)
            if (result.status === 'rejected') console.error('Cron task failed:', result.reason)
        }),
    } as const
    const task = crons[controller.cron as keyof typeof crons]
    if (task) ctx.waitUntil(task(env, ctx))
  },
} satisfies ExportedHandler<Env, processPendingTipMessage.Body | processSlackReactionMessage.Body>

declare module '@tanstack/react-start' {
  interface Register {
    server: {
      requestContext: {
        ctx: ExecutionContext
        env: Env
        request: Request
      }
    }
  }
}

// TODO: Remove when TanStack Start server-entry imports Register from react-start.
// https://github.com/TanStack/router/issues/7353
import type {} from '@tanstack/react-start'
declare module '@tanstack/react-router' {
  interface Register {
    server: {
      requestContext: {
        ctx: ExecutionContext
        env: Env
        request: Request
      }
    }
  }
}

export { TipbotChatStateDO } from '#/objects/chatState.ts'
export class TempoIdSessions extends TempoId.Sessions {}
// Unused since Tempo ID replaced the wallet sign-in. Production's Deploy Broker checks the classes
// the live Worker exports and cannot delete one without a policy change, so it stays exported.
export class NonceStorage extends DurableObject {}
