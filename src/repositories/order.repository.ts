import { OrderModel, IOrder, CreateOrderDto } from '../models/order.model';

/**
 * OrderRepository
 *
 * Owns all database interactions for orders.
 * All methods are async — Mongoose operations return Promises.
 * No business logic lives here, only data access.
 */
export class OrderRepository {

  /**
   * createOrder(dto)
   *
   * Inserts a new order document and returns the fully persisted document.
   *
   * Unlike the SQLite version (which needed a separate SELECT to retrieve
   * the auto-generated id), Mongoose's create() returns the saved document
   * including _id and created_at in a single round-trip.
   *
   * This method should be called inside the same logical operation as
   * completeRequest() on the idempotency repository. Wrapping both in a
   * MongoDB session transaction gives full ACID guarantees — the service
   * layer can pass a ClientSession for this if needed.
   *
   * @param dto - The order data to persist.
   * @returns   The saved Order document with all auto-generated fields (_id, created_at).
   */
  async createOrder(dto: CreateOrderDto): Promise<IOrder> {
    const order = await OrderModel.create({
      ...(dto._id ? { _id: dto._id } : {}),  // use pre-generated id if supplied
      user_id: dto.user_id,
      amount: dto.amount,
      items: dto.items,
    });
    return order;
  }

  /**
   * countOrders(userId)
   *
   * Returns the total number of orders ever placed by a specific user.
   *
   * Uses MongoDB's countDocuments() with the user_id index, so it does
   * not load any documents into memory — it is a pure index operation.
   *
   * Useful for:
   *   - Rate-limiting: reject the request if a user has exceeded N orders.
   *   - Fraud detection: flag users with unusually high order volumes.
   *   - Analytics: track user engagement and order frequency.
   *
   * @param userId - The user whose orders should be counted.
   * @returns      Total order count as a non-negative integer.
   */
  async countOrders(userId: string): Promise<number> {
    return OrderModel.countDocuments({ user_id: userId });
  }

  /**
   * findOrderById(id)
   *
   * Fetches a single order by its MongoDB _id.
   * Returns null if the document does not exist.
   *
   * `.lean()` returns a plain object for faster reads when you only need
   * to inspect the data, not call Mongoose instance methods on it.
   *
   * @param id - The MongoDB ObjectId string of the order.
   * @returns   The order document, or null if not found.
   */
  async findOrderById(id: string): Promise<IOrder | null> {
    return OrderModel.findById(id).lean<IOrder>();
  }
}
