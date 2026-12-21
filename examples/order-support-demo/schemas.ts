import { createZodPiiFence } from '@gate/pii';
import { z } from 'zod';

export const CustomerOrderSchema = z.object({
  id: z.string(),
  fullName: z.string().describe('@sensitive:PERSON'),
  email: z.string().describe('@sensitive:EMAIL'),
});

export type CustomerOrder = z.infer<typeof CustomerOrderSchema>;

export const orderPiiFence = createZodPiiFence(CustomerOrderSchema);
