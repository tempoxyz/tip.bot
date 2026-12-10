import * as Chat from '#/chat.ts'

export async function checkTipBatches(_env: Env, _ctx: ExecutionContext) {
  await Chat.getChat().initialize()
  await Chat.checkTipBatches()
}
