import {
  stripeTools,
  executeListStripeCoupons,
  executeGetStripeCoupon,
  executeListStripeDiscounts,
  listStripeCouponsSchema,
  getStripeCouponSchema,
  listStripeDiscountsSchema,
} from '../tools/stripe';
import { configOrEnvHealth, unsetEnv } from './health';
import { connectorSettings } from './settings';
import { unknownTool, type Connector } from './types';

/** Read-only Stripe: coupon settings and discount end dates. */
export const stripeConnector: Connector = {
  type: 'stripe',
  tools: stripeTools,
  concurrencySafe: ['list_stripe_coupons', 'get_stripe_coupon', 'list_stripe_discounts'],
  promptSection: () => undefined,
  async execute(name, toolInput, { connectors }) {
    const settings = connectorSettings(connectors, 'stripe');
    switch (name) {
      case 'list_stripe_coupons':
        return { type: 'data', data: await executeListStripeCoupons(listStripeCouponsSchema.parse(toolInput), settings) };
      case 'get_stripe_coupon':
        return { type: 'data', data: await executeGetStripeCoupon(getStripeCouponSchema.parse(toolInput), settings) };
      case 'list_stripe_discounts':
        return { type: 'data', data: await executeListStripeDiscounts(listStripeDiscountsSchema.parse(toolInput), settings) };
      default:
        return unknownTool(name);
    }
  },
  health: async (stored, deploymentEnv) => configOrEnvHealth(stored, 'stripe', () => unsetEnv('STRIPE_RESTRICTED_KEY'), deploymentEnv),
};
