import { Address } from 'ox'
import * as Claim from '#/lib/claim.ts'
import * as DB from '#db/client.ts'

/**
 * Sweeps open claimable accounts: one whose member connected another wallet forwards its balance
 * there, and one whose pending-tip window ended refunds its tips to their senders.
 */
export async function sweepClaimableAccounts(env: Env, _ctx?: ExecutionContext) {
  const db = DB.create(env.DB)
  const now = new Date().toISOString()
  const rows = await db
    .selectFrom('claimable_account')
    .innerJoin(
      'provider_identity',
      'provider_identity.id',
      'claimable_account.provider_identity_id',
    )
    // The member's wallet, unless it is a claimed account, which takes another chain's tips only
    // through that account's own claim.
    .leftJoin('account', (join) =>
      join
        .onRef('account.id', '=', 'provider_identity.account_id')
        .on('account.id', 'not in', (eb) =>
          eb.selectFrom('claimable_account as claimed').select('claimed.account_id'),
        ),
    )
    .select(['account.address as connected_address', 'claimable_account.id'])
    .where('claimable_account.claimed_at', 'is', null)
    .where('claimable_account.swept_at', 'is', null)
    .where((eb) =>
      eb.or([eb('claimable_account.expires_at', '<=', now), eb('account.id', 'is not', null)]),
    )
    .orderBy('claimable_account.expires_at', 'asc')
    .limit(10)
    .execute()
  await Promise.all(
    rows.map((row) =>
      Claim.sweep(
        env,
        db,
        row.connected_address
          ? { id: row.id, kind: 'forward', to: Address.checksum(row.connected_address) }
          : { id: row.id, kind: 'refund' },
      ).catch((error) => {
        console.error('Claimable account sweep failed:', row.id, error)
      }),
    ),
  )
}
