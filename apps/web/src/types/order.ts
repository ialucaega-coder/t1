export type OrderStatus = string;

export interface Order {
  id: string;
  status: string;
  totalPrice: number;
  notes?: string | null;
  createdAt: string;
  client: { id: string; name: string; phone?: string };
  items: { id: string; quantity: number; price: number; product: { name: string } }[];
  /** Solo en la respuesta de una cancelación: qué se repuso y cuánto se asentó como reembolso. */
  cancellation?: { stockRecorded: boolean; refundedAmount: number };
}

export interface CreateOrderData {
  items: { productId: string; quantity: number }[];
  paymentMethod: 'CASH' | 'CARD' | 'TRANSFER' | 'QR';
  clientId?: string;
  notes?: string;
}
