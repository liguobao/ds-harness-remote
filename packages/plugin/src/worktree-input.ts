import { z } from 'zod'

export const worktreeBranchSchema = z.string().min(1).max(256)
  .refine(value => value.trim().length > 0 && !/[\u0000-\u001f\u007f]/u.test(value))

export const worktreeNameSchema = z.string().min(1).max(256)
  .refine(value => value.trim().length > 0 && !value.startsWith('-')
    && value !== '.' && !value.includes('..') && !/[\\/\u0000-\u001f\u007f]/u.test(value))
