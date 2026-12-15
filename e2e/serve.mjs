import { serve } from "@restatedev/restate-sdk";
import { defineQuoteService } from "./dist/10-coroutine.js";
import { checkout, inventory } from "./dist/11-inventory.js";

const quotes = defineQuoteService({ price: async () => 100, discount: async () => 15 });
serve({ services: [quotes, inventory, checkout], port: 9080 });
