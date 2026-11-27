import { z } from '../../common/openapi/zod.js';
import { sanitizeCurrencyString } from '../../common/utils/currency-sanitizer.js';
import {
  TransactionAmountSchema,
  TransactionVersionSchema,
} from '../transactions/transaction.schema.js';

export const TransferFeeSchema = z.preprocess(
  sanitizeCurrencyString,
  z
    .string()
    .regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,2})?$/)
    .openapi({
      description:
        'Optional non-negative decimal(20,2) transfer admin fee string; recorded as an EXPENSE on the source account when greater than zero.',
      example: '2500.00',
    }),
);

export const CreateTransferSchema = z
  .strictObject({
    from_account_id: z.uuid(),
    to_account_id: z.uuid(),
    amount: TransactionAmountSchema,
    fee: TransferFeeSchema.optional(),
    fee_category_id: z.uuid().optional(),
    transacted_at: z.iso.datetime({ offset: true }),
    description: z.string().trim().min(1).max(5000).nullable().default(null),
  })
  .refine((value) => value.from_account_id !== value.to_account_id, {
    message: 'Akun asal dan tujuan harus berbeda.',
    path: ['to_account_id'],
  });
export const TransferDtoSchema = z.strictObject({
  id: z.uuid(),
  from_account_id: z.uuid(),
  to_account_id: z.uuid(),
  from_transaction_id: z.uuid(),
  to_transaction_id: z.uuid(),
  amount: TransactionAmountSchema,
  fee: TransferFeeSchema.optional(),
  fee_transaction_id: z.uuid().nullable().optional(),
  transacted_at: z.iso.datetime(),
  description: z.string().nullable(),
  version: TransactionVersionSchema,
  created_by: z.uuid(),
  updated_by: z.uuid(),
  deleted_by: z.uuid().nullable(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  deleted_at: z.iso.datetime().nullable(),
});
export type CreateTransferInput = z.infer<typeof CreateTransferSchema>;
export type TransferDto = z.infer<typeof TransferDtoSchema>;

export const TransferIdParamsSchema = z.strictObject({ id: z.uuid() });

export const DeleteTransferQuerySchema = z.strictObject({
  version: TransactionVersionSchema.optional(),
});

export const UpdateTransferSchema = z
  .strictObject({
    from_account_id: z.uuid().optional(),
    to_account_id: z.uuid().optional(),
    amount: TransactionAmountSchema.optional(),
    transacted_at: z.iso.datetime({ offset: true }).optional(),
    description: z.string().trim().min(1).max(5000).nullable().optional(),
    version: TransactionVersionSchema,
  })
  .refine(
    (value) => Object.keys(value).some((key) => key !== 'version'),
    'Minimal satu field harus diubah.',
  )
  .refine(
    (value) =>
      value.from_account_id === undefined ||
      value.to_account_id === undefined ||
      value.from_account_id !== value.to_account_id,
    {
      message: 'Akun asal dan tujuan harus berbeda.',
      path: ['to_account_id'],
    },
  );

export type UpdateTransferInput = z.infer<typeof UpdateTransferSchema>;

