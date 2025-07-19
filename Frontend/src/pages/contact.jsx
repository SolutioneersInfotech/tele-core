import React, { useState } from 'react';

const WhatsAppContactsPage = () => {
  const [activeTab, setActiveTab] = useState('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [sidebarSearch, setSidebarSearch] = useState('');
  const [contacts, setContacts] = useState([]);

  const menuItems = [
    { icon: 'fas fa-tachometer-alt', label: 'Dashboard', active: false },
    { icon: 'fas fa-comments', label: 'Conversations', active: false },
    { icon: 'fas fa-address-book', label: 'Contacts', active: true },
    { icon: 'fas fa-file-alt', label: 'Templates', active: false },
    { icon: 'fas fa-chart-bar', label: 'Reports', active: false },
    { icon: 'fas fa-cog', label: 'Settings', active: false },
  ];

  const quickActions = [
    { icon: 'fas fa-plus', label: 'New Chat' },
    { icon: 'fas fa-plus', label: 'New Template' },
    { icon: 'fas fa-plus', label: 'Add Contact' },
  ];

  const tabs = [
    { id: 'all', label: 'All Contacts' },
    { id: 'active', label: 'Active' },
    { id: 'groups', label: 'Groups' },
    { id: 'blocked', label: 'Blocked' },
  ];

  const handleAddContact = () => {
    // Add your contact creation logic here
    console.log('Add contact clicked');
  };

  const handleExport = () => {
    // Add your export logic here
    console.log('Export clicked');
  };

  const handleImport = () => {
    // Add your import logic here
    console.log('Import clicked');
  };

  return (
    <div className="flex h-screen bg-gray-50">
      {/* Sidebar */}
      <div className="w-52 bg-white border-r border-gray-200 flex flex-col overflow-y-auto">
        {/* Logo Section */}
        <div className="p-5 border-b border-gray-200">
          <div className="flex items-center space-x-2">
            <div className="w-6 h-6 bg-green-500 rounded-full flex items-center justify-center">
              <i className="fab fa-whatsapp text-white text-sm"></i>
            </div>
            <span className="font-medium text-gray-900">WhatsApp Business</span>
          </div>
        </div>

        {/* Search Box */}
        <div className="p-4 border-b border-gray-200">
          <div className="relative">
            <input 
              type="text" 
              placeholder="Search..." 
              value={sidebarSearch}
              onChange={(e) => setSidebarSearch(e.target.value)}
              className="w-full pl-3 pr-3 py-2 text-sm border border-gray-300 rounded-md bg-gray-50 focus:bg-white focus:border-green-500 focus:outline-none"
            />
          </div>
        </div>

        {/* Main Menu */}
        <div className="flex-1">
          <div className="py-2">
            <div className="px-5 py-2">
              <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider">Main Menu</h3>
            </div>
            <nav className="space-y-1">
              {menuItems.map((item, index) => (
                <a 
                  key={index}
                  href="#" 
                  className={`flex items-center px-5 py-3 text-sm transition-colors ${
                    item.active 
                      ? 'text-green-700 bg-green-50 border-r-2 border-green-500' 
                      : 'text-gray-700 hover:bg-gray-50'
                  }`}
                >
                  <i className={`${item.icon} mr-3 ${item.active ? 'text-green-500' : 'text-gray-400'}`}></i>
                  {item.label}
                </a>
              ))}
            </nav>
          </div>

          {/* Quick Actions */}
          <div className="mt-auto border-t border-gray-200">
            <div className="px-5 py-2">
              <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider">Quick Actions</h3>
            </div>
            <div className="space-y-1">
              {quickActions.map((action, index) => (
                <button 
                  key={index}
                  className="w-full flex items-center px-5 py-3 text-sm text-gray-700 hover:bg-gray-50 transition-colors text-left"
                >
                  <i className={`${action.icon} mr-3 text-gray-400`}></i>
                  {action.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Help Section */}
        <div className="border-t border-gray-200">
          <button className="w-full flex items-center px-5 py-3 text-sm text-gray-700 hover:bg-gray-50 transition-colors text-left">
            <i className="fas fa-bell mr-3 text-gray-400"></i>
            Notifications
          </button>
          <button className="w-full flex items-center px-5 py-3 text-sm text-gray-700 hover:bg-gray-50 transition-colors text-left">
            <i className="fas fa-question-circle mr-3 text-gray-400"></i>
            Help & Support
          </button>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 bg-white flex flex-col">
        {/* Header */}
        <div className="px-8 py-6 border-b border-gray-200 flex justify-between items-center">
          <h1 className="text-3xl font-normal text-gray-900">Contacts</h1>
          
          <div className="flex space-x-3">
            <button 
              onClick={handleExport}
              className="flex items-center px-4 py-2 border border-gray-300 rounded-md text-sm text-gray-700 bg-white hover:bg-gray-50 transition-colors"
            >
              <i className="fas fa-download mr-2"></i>
              Export
            </button>
            <button 
              onClick={handleImport}
              className="flex items-center px-4 py-2 border border-gray-300 rounded-md text-sm text-gray-700 bg-white hover:bg-gray-50 transition-colors"
            >
              <i className="fas fa-upload mr-2"></i>
              Import
            </button>
            <button 
              onClick={handleAddContact}
              className="flex items-center px-4 py-2 bg-green-500 text-white rounded-md text-sm hover:bg-green-600 transition-colors"
            >
              <i className="fas fa-plus mr-2"></i>
              Add Contact
            </button>
          </div>
        </div>

        {/* Content Section */}
        <div className="px-8 py-6 flex-1">
          {/* Search Bar */}
          <div className="flex items-center mb-6">
            <div className="relative flex-1">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <i className="fas fa-search text-gray-400"></i>
              </div>
              <input
                type="text"
                placeholder="Search contacts..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="block w-full pl-10 pr-3 py-3 border border-gray-300 rounded-md leading-5 bg-white placeholder-gray-500 focus:outline-none focus:placeholder-gray-400 focus:ring-1 focus:ring-green-500 focus:border-green-500"
              />
            </div>
            <button className="ml-3 p-3 border border-gray-300 rounded-md bg-white hover:bg-gray-50 transition-colors">
              <i className="fas fa-filter text-gray-400"></i>
            </button>
          </div>

          {/* Tabs */}
          <div className="border-b border-gray-200 mb-6">
            <nav className="-mb-px flex space-x-8">
              {tabs.map((tab) => (
                <button
                  key={tab.id}
                  onClick={() => setActiveTab(tab.id)}
                  className={`py-3 px-1 border-b-2 font-medium text-sm ${
                    activeTab === tab.id
                      ? 'border-green-500 text-green-600'
                      : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </nav>
          </div>

          {/* Contact List Header */}
          <div className="mb-6">
            <h2 className="text-xl font-medium text-gray-900 mb-2">Contact List</h2>
            <p className="text-gray-600 text-sm">Manage your contacts and customer information</p>
          </div>

          {/* Table Header */}
          <div className="grid grid-cols-6 gap-4 py-3 border-b border-gray-200 text-xs font-medium text-gray-500 uppercase tracking-wider">
            <div>Name</div>
            <div>Phone</div>
            <div>Tags</div>
            <div>Last Contact</div>
            <div>Status</div>
            <div>Actions</div>
          </div>

          {/* Empty State */}
          <div className="text-center py-16">
            <div className="w-16 h-16 mx-auto mb-4 bg-gray-100 rounded-full flex items-center justify-center">
              <i className="fas fa-address-book text-2xl text-gray-400"></i>
            </div>
            <p className="text-gray-500 text-lg mb-2">No contacts found.</p>
            <p className="text-gray-400 text-sm mb-6">Get started by adding your first contact.</p>
            <button 
              onClick={handleAddContact}
              className="inline-flex items-center px-4 py-2 bg-green-500 text-white rounded-md text-sm hover:bg-green-600 transition-colors"
            >
              <i className="fas fa-plus mr-2"></i>
              Add Contact
            </button>
          </div>
        </div>
      </div>

      {/* Bottom notification bar */}
      <div className="fixed bottom-0 left-0 right-0 bg-gray-800 text-white px-4 py-2 flex items-center justify-between text-sm">
        <div className="flex items-center space-x-4">
          <span>meet.google.com is sharing your screen</span>
        </div>
        <div className="flex items-center space-x-3">
          <button className="px-3 py-1 bg-blue-600 rounded text-xs hover:bg-blue-700 transition-colors">
            Stop sharing
          </button>
          <button className="text-gray-300 hover:text-white">
            Hide
          </button>
        </div>
      </div>
    </div>
  );
};

export default WhatsAppContactsPage;