const express = require("express");
const mongoose = require("mongoose");
const http = require("http");
const socketIo = require("socket.io");

const Book = require("./models/Book");
const Contact = require("./models/Contact");
const Order = require("./models/Order");
const Customer = require("./models/Customer");
const Analytics = require("./models/Analytics");

const app = express();
const server = http.createServer(app);
const io = socketIo(server);

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
app.use(express.static("public"));

mongoose
  .connect("mongodb://127.0.0.1:27017/Ecommerce")
  .then(() => console.log("MongoDB connected"))
  .catch((err) => console.error("MongoDB connection error:", err));

let cart = {};
let adminCart = [];

function cartItems() {
  return Object.values(cart);
}

function publishCart() {
  const items = cartItems();
  io.emit("cartUpdated", items);
  io.emit("adminCartUpdated", items);
}

function cleanMoney(value) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : 0;
}

async function restoreOrderStock(order) {
  if (!order || !Array.isArray(order.items)) return;

  for (const item of order.items) {
    const bookId = item.bookId || item._id;
    const quantity = Number(item.quantity) || 0;

    if (!bookId || quantity <= 0) continue;

    const updatedBook = await Book.findByIdAndUpdate(
      bookId,
      { $inc: { stock: quantity } },
      { new: true },
    );

    if (updatedBook) {
      io.emit("bookStockUpdated", updatedBook);
    }
  }

  io.emit("booksUpdated");
}

app.get("/books", async (req, res) => {
  const books = await Book.find().sort({ createdAt: -1, _id: -1 });
  res.json(books);
});

app.get("/books/:id", async (req, res) => {
  try {
    const book = await Book.findById(req.params.id);
    if (!book) {
      return res.status(404).json({ message: "Book not found" });
    }
    res.json(book);
  } catch (err) {
    res.status(400).json({ message: "Invalid book id" });
  }
});

app.get("/customer/orders", async (req, res) => {
  const { email } = req.query;
  if (!email) {
    return res.status(400).json({ message: "Customer email is required" });
  }

  const orders = await Order.find({ email }).sort({ createdAt: -1 });
  res.json(orders);
});

app.get("/customer/order/:id", async (req, res) => {
  const { email } = req.query;
  if (!email) {
    return res.status(400).json({ message: "Customer email is required" });
  }

  try {
    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }
    if (order.email !== email) {
      return res.status(403).json({ message: "Unauthorized access to order" });
    }
    res.json(order);
  } catch (err) {
    res.status(400).json({ message: "Invalid order id" });
  }
});

app.delete("/customer/order/:id", async (req, res) => {
  const { email } = req.query;
  if (!email) {
    return res.status(400).json({ message: "Customer email is required" });
  }

  try {
    const order = await Order.findOneAndDelete({ _id: req.params.id, email });
    if (!order) {
      return res.status(404).json({ message: "Order not found or unauthorized" });
    }
    res.json({ message: "Order removed successfully" });
  } catch (err) {
    res.status(400).json({ message: "Invalid order id" });
  }
});

app.get("/cart", (req, res) => {
  res.json(cartItems());
});

app.post("/cart", async (req, res) => {
  const book = req.body;

  if (!book || !book._id || !book.title) {
    return res.status(400).json({ message: "Invalid product" });
  }

  const dbBook = await Book.findOneAndUpdate(
    { _id: book._id, stock: { $gte: 1 } },
    { $inc: { stock: -1 } },
    { new: true },
  );

  if (!dbBook) {
    return res.status(400).json({
      message: `${book.title} is out of stock.`,
    });
  }

  const nextQuantity = (cart[dbBook.title]?.quantity || 0) + 1;
  cart[dbBook.title] = {
    _id: dbBook._id,
    title: dbBook.title,
    author: dbBook.author,
    price: dbBook.price,
    genre: dbBook.genre,
    image: dbBook.image,
    quantity: nextQuantity,
  };

  publishCart();
  io.emit("bookStockUpdated", dbBook);
  res.json({
    message: "Book added to cart",
    added: nextQuantity === 1,
    quantity: nextQuantity,
    cart: cartItems(),
  });
});

app.post("/cart/remove", async (req, res) => {
  const cartItem = cart[req.body.title];
  if (!cartItem) {
    return res.status(404).json({ message: "Item not found in cart" });
  }

  const updatedBook = await Book.findByIdAndUpdate(
    cartItem._id,
    { $inc: { stock: cartItem.quantity } },
    { new: true },
  );

  delete cart[req.body.title];
  publishCart();
  if (updatedBook) {
    io.emit("bookStockUpdated", updatedBook);
  }
  res.json({ message: "Item removed from cart" });
});

app.post("/cart/update-quantity", async (req, res) => {
  const { title } = req.body;
  const quantity = Number(req.body.quantity);
  const cartItem = cart[title];

  if (!cartItem) {
    return res.status(404).json({ message: "Item not found in cart" });
  }

  if (!Number.isInteger(quantity) || quantity <= 0) {
    const updatedBook = await Book.findByIdAndUpdate(
      cartItem._id,
      { $inc: { stock: cartItem.quantity } },
      { new: true },
    );

    delete cart[title];
    publishCart();
    if (updatedBook) {
      io.emit("bookStockUpdated", updatedBook);
    }
    return res.json({ message: "Item removed from cart" });
  }

  const delta = quantity - cartItem.quantity;
  let updatedBook = null;

  if (delta > 0) {
    updatedBook = await Book.findOneAndUpdate(
      { _id: cartItem._id, stock: { $gte: delta } },
      { $inc: { stock: -delta } },
      { new: true },
    );

    if (!updatedBook) {
      const dbBook = await Book.findById(cartItem._id);
      return res.status(400).json({
        message: `Only ${dbBook?.stock || 0} more copy/copies available for ${title}.`,
      });
    }
  } else if (delta < 0) {
    updatedBook = await Book.findByIdAndUpdate(
      cartItem._id,
      { $inc: { stock: Math.abs(delta) } },
      { new: true },
    );
  }

  cart[title].quantity = quantity;
  publishCart();
  if (updatedBook) {
    io.emit("bookStockUpdated", updatedBook);
  }
  res.json({ message: "Quantity updated" });
});

app.post("/cart/clear", async (req, res) => {
  const items = cartItems();

  for (const item of items) {
    const updatedBook = await Book.findByIdAndUpdate(
      item._id,
      { $inc: { stock: item.quantity } },
      { new: true },
    );

    if (updatedBook) {
      io.emit("bookStockUpdated", updatedBook);
    }
  }

  cart = {};
  publishCart();
  res.json({ message: "Cart cleared" });
});

app.post("/contact", async (req, res) => {
  const contact = new Contact(req.body);
  await contact.save();
  res.json({ message: "Message received" });
});

app.post("/order", async (req, res) => {
  const {
    name,
    email,
    address,
    paymentMethod,
    paymentStatus,
    transactionId,
    items,
    totalAmount,
    specialInstructions,
  } = req.body;

  if (!name || !email || !address || !paymentMethod) {
    return res.status(400).json({ message: "Missing checkout information" });
  }

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ message: "Cart is empty" });
  }

  for (const item of items) {
    const bookId = item._id || item.bookId;
    const quantity = Number(item.quantity);

    if (!bookId || !Number.isInteger(quantity) || quantity <= 0) {
      return res.status(400).json({ message: "Invalid cart item" });
    }
  }

  const orderItems = items.map((item) => ({
    bookId: String(item._id || item.bookId),
    title: item.title,
    price: cleanMoney(item.price),
    quantity: Number(item.quantity),
    image: item.image || "",
  }));

  const order = new Order({
    name,
    email,
    address,
    paymentMethod,
    paymentStatus:
      paymentStatus || (paymentMethod === "cod" ? "pending" : "paid"),
    transactionId: transactionId || "",
    items: orderItems,
    totalAmount: cleanMoney(totalAmount),
    specialInstructions: specialInstructions || "",
    status: "pending",
  });

  await order.save();

  adminCart.push({
    orderId: order._id,
    items: orderItems,
    totalAmount: order.totalAmount,
    name,
    email,
    status: "pending",
    createdAt: new Date(),
  });

  cart = {};
  publishCart();
  io.emit("newOrder", order);

  res.json({
    message: "Order placed successfully!",
    orderId: order._id,
  });
});

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin123";

app.post("/admin/login", (req, res) => {
  const { password } = req.body;
  res.json({
    success: password === ADMIN_PASSWORD,
    message:
      password === ADMIN_PASSWORD ? "Login successful" : "Invalid password",
  });
});

app.get("/admin/cart", (req, res) => {
  res.json(cartItems());
});

app.get("/admin/orders", async (req, res) => {
  const orders = await Order.find().sort({ createdAt: -1 });
  res.json(orders);
});

app.post("/admin/order/status", async (req, res) => {
  const { orderId, status } = req.body;
  const allowedStatuses = [
    "pending",
    "processing",
    "shipped",
    "delivered",
    "cancelled",
  ];

  if (!allowedStatuses.includes(status)) {
    return res.status(400).json({ message: "Invalid order status" });
  }

  const order = await Order.findById(orderId);
  if (!order) {
    return res.status(404).json({ message: "Order not found" });
  }

  if (status === "cancelled" && !order.cancelled) {
    await restoreOrderStock(order);
    order.cancelled = true;
    order.cancellationReason = "Cancelled by admin";
  }

  order.status = status;
  await order.save();

  if (status === "delivered" || status === "cancelled") {
    adminCart = adminCart.filter(
      (entry) => entry.orderId.toString() !== orderId.toString(),
    );
  }

  io.emit("orderStatusUpdated", order);
  io.emit("adminCartUpdated", cartItems());
  res.json({ message: "Order status updated", order });
});

app.post("/admin/order/cancel", async (req, res) => {
  const { orderId, reason } = req.body;
  const order = await Order.findById(orderId);

  if (!order) {
    return res.status(404).json({ message: "Order not found" });
  }

  if (!order.cancelled) {
    await restoreOrderStock(order);
    order.cancelled = true;
    order.status = "cancelled";
    order.cancellationReason = reason || "Cancelled by admin";
    await order.save();
  }

  adminCart = adminCart.filter(
    (entry) => entry.orderId.toString() !== orderId.toString(),
  );

  io.emit("orderCancelled", order);
  io.emit("adminCartUpdated", cartItems());
  res.json({ message: "Order cancelled successfully", order });
});

app.post("/admin/book/add", async (req, res) => {
  const { title, author, price, genre, description, image, stock } = req.body;
  const parsedPrice = cleanMoney(price);
  const parsedStock = Number(stock);

  if (
    !title ||
    !author ||
    !genre ||
    !description ||
    !image ||
    parsedPrice <= 0 ||
    !Number.isInteger(parsedStock) ||
    parsedStock < 0
  ) {
    return res.status(400).json({ message: "Invalid book data" });
  }

  const newBook = new Book({
    title,
    author,
    price: parsedPrice,
    genre,
    description,
    image,
    stock: parsedStock,
  });

  await newBook.save();
  io.emit("bookAdded", newBook);
  io.emit("booksUpdated");
  res.json({ message: "Book added successfully", book: newBook });
});

app.post("/admin/book/remove", async (req, res) => {
  const { bookId } = req.body;
  await Book.findByIdAndDelete(bookId);
  io.emit("bookRemoved", bookId);
  io.emit("booksUpdated");
  res.json({ message: "Book removed successfully" });
});

app.post("/admin/book/update", async (req, res) => {
  const { bookId, title, author, price, genre, image, stock } = req.body;
  const parsedPrice = cleanMoney(price);
  const parsedStock = Number(stock);

  if (
    !bookId ||
    !title ||
    !author ||
    !genre ||
    !image ||
    parsedPrice <= 0 ||
    !Number.isInteger(parsedStock) ||
    parsedStock < 0
  ) {
    return res.status(400).json({ message: "Invalid book data" });
  }

  const updatedBook = await Book.findByIdAndUpdate(
    bookId,
    { title, author, price: parsedPrice, genre, image, stock: parsedStock },
    { new: true },
  );

  io.emit("bookUpdated", updatedBook);
  io.emit("bookStockUpdated", updatedBook);
  io.emit("booksUpdated");
  res.json({ message: "Book updated successfully", book: updatedBook });
});

app.post("/admin/book/restock", async (req, res) => {
  const { bookId } = req.body;
  const quantity = Number(req.body.quantity);

  if (!bookId || !Number.isInteger(quantity) || quantity <= 0) {
    return res.status(400).json({ message: "Invalid bookId or quantity" });
  }

  const updatedBook = await Book.findByIdAndUpdate(
    bookId,
    { $inc: { stock: quantity } },
    { new: true },
  );

  if (!updatedBook) {
    return res.status(404).json({ message: "Book not found" });
  }

  io.emit("bookStockUpdated", updatedBook);
  io.emit("booksUpdated");
  res.json({
    message: `Book restocked successfully. New stock: ${updatedBook.stock}`,
    book: updatedBook,
  });
});

app.get("/admin/books", async (req, res) => {
  const books = await Book.find().sort({ createdAt: -1, _id: -1 });
  res.json(books);
});

app.post("/customer/register", async (req, res) => {
  const { name, email } = req.body;
  let customer = await Customer.findOne({ email });

  if (!customer) {
    customer = new Customer({ name, email });
    await customer.save();
  }

  const now = new Date();
  const hour = `${now.getHours()}:00`;
  let analytics = await Analytics.findOne({
    hour,
    date: { $gte: new Date(now.getFullYear(), now.getMonth(), now.getDate()) },
  });

  if (analytics) {
    analytics.visits += 1;
    await analytics.save();
  } else {
    analytics = new Analytics({ hour, visits: 1 });
    await analytics.save();
  }

  io.emit("analyticsUpdated");
  res.json({ message: "Registration successful", customer });
});

app.get("/admin/analytics", async (req, res) => {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const analytics = await Analytics.find({ date: { $gte: today } }).sort({
    hour: 1,
  });
  res.json(analytics);
});

app.get("/admin/stats", async (req, res) => {
  const totalOrders = await Order.countDocuments();
  const deliveredOrders = await Order.countDocuments({ status: "delivered" });
  const pendingOrders = await Order.countDocuments({ status: "pending" });
  const cancelledOrders = await Order.countDocuments({ cancelled: true });

  const totalRevenue = await Order.aggregate([
    { $match: { cancelled: false } },
    { $group: { _id: null, total: { $sum: "$totalAmount" } } },
  ]);

  const totalCustomers = await Customer.countDocuments();
  const activeCartItems = cartItems().reduce(
    (sum, item) => sum + (item.quantity || 0),
    0,
  );

  res.json({
    totalOrders,
    deliveredOrders,
    pendingOrders,
    cancelledOrders,
    totalRevenue: totalRevenue[0]?.total || 0,
    totalCustomers,
    activeCartItems,
  });
});

app.get("/admin/customers", async (req, res) => {
  const customers = await Customer.find().sort({ registeredAt: -1 });
  res.json(customers);
});

io.on("connection", (socket) => {
  console.log("User connected");
  socket.emit("cartUpdated", cartItems());
  socket.emit("adminCartUpdated", cartItems());
});

let port = process.env.PORT || 3000;

function startServer(attemptPort) {
  server
    .listen(attemptPort, () => {
      console.log("Server running on http://localhost:" + attemptPort);
      console.log("Shop: http://localhost:" + attemptPort + "/welcome.html");
      console.log("Admin: http://localhost:" + attemptPort + "/admin.html");
    })
    .on("error", (err) => {
      if (err.code === "EADDRINUSE") {
        startServer(attemptPort + 1);
      } else {
        throw err;
      }
    });
}

startServer(port);
